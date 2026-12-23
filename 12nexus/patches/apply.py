"""Changes nERP makes to the framework underneath it, applied while the image is built.

1. Usage telemetry and remote error tracking are removed from the code, so no setting, key
   or environment variable can switch them on. (The weekly update check stays.)
2. Names and links of the upstream products are taken off pages, emails and menus.

Every edit must match exactly once: if an upgrade changes the code underneath, the build
stops here instead of shipping a copy that quietly reports usage again.
Copyright notices and licence files are not touched.
"""

import glob
import re
import sys
from pathlib import Path

BENCH = Path("/home/frappe/frappe-bench")
FRAPPE = BENCH / "apps/frappe/frappe"
DIST = FRAPPE / "public/dist/js"


def edit(path, *pairs):
	file = Path(path)
	text = file.read_text()
	for old, new in pairs:
		if (n := text.count(old)) != 1:
			sys.exit(f"{file}: expected exactly one match, found {n}: {old[:90]!r}")
		text = text.replace(old, new)
	file.write_text(text)


def bundle(pattern):
	files = [f for f in glob.glob(str(DIST / pattern)) if f.endswith(".js")]
	if len(files) != 1:
		sys.exit(f"expected one {pattern}, found {files}")
	return Path(files[0])


# --- 1. Telemetry -----------------------------------------------------------------------

pulse = FRAPPE / "utils/telemetry/pulse"

(pulse / "client.py").write_text('''"""Usage telemetry is removed from nERP. These no-ops keep the callers working."""

import frappe


def is_enabled() -> bool:
	return False


@frappe.whitelist(allow_guest=True)
def boot_config() -> dict:
	return {"enabled": False}


def capture(*args, **kwargs):
	pass


def identify(*args, **kwargs):
	pass


def alias(*args, **kwargs):
	pass


def send_queued_events():
	pass


@frappe.whitelist()
def get_debug_info(*args, **kwargs):
	frappe.only_for("System Manager")
	return {"is_enabled": False}
''')

(pulse / "transport.py").write_text('''class PulseHTTP:
	"""Usage telemetry is removed from nERP: nothing is ever sent."""

	def post(self, *args, **kwargs):
		return None
''')

edit(pulse / "utils.py", ('DEFAULT_PULSE_HOST = "https://pulse.m.frappe.cloud"', 'DEFAULT_PULSE_HOST = "http://127.0.0.1:9"'))
edit(FRAPPE / "hooks.py", ('\t\t\t"frappe.utils.telemetry.pulse.client.send_queued_events",\n', ""))
edit(FRAPPE / "utils/install.py", ('"enable_telemetry": 1', '"enable_telemetry": 0'))
edit(
	FRAPPE / "desk/page/setup_wizard/setup_wizard.py",
	('"enable_telemetry", cint(telemetry_enabled))', '"enable_telemetry", 0)'),
)
edit(
	FRAPPE / "core/doctype/system_settings/system_settings.json",
	(
		'"label": "Allow Sending Usage Data for Improving Applications"',
		'"hidden": 1,\n   "label": "Allow Sending Usage Data for Improving Applications"',
	),
)

# Remote error tracking
edit(FRAPPE / "app.py", ('if sentry_dsn := os.getenv("FRAPPE_SENTRY_DSN"):', "if sentry_dsn := None:  # removed in nERP"))
edit(FRAPPE / "utils/background_jobs.py", ('\tsentry_dsn = os.getenv("FRAPPE_SENTRY_DSN")\n', "\tsentry_dsn = None  # removed in nERP\n"))
edit(
	FRAPPE / "www/desk.py",
	('if frappe.get_system_settings("enable_telemetry") and os.getenv("FRAPPE_SENTRY_DSN"):', "if False:  # removed in nERP"),
	('or "Frappe"', 'or "nERP"'),
)
sentry_py = FRAPPE / "utils/sentry.py"
gate = '\tif not frappe.get_system_settings("enable_telemetry"):\n\t\treturn\n'
text = sentry_py.read_text()
if gate not in text:
	sys.exit(f"{sentry_py}: opt-in check not found")
sentry_py.write_text(text.replace(gate, "\treturn  # removed in nERP\n"))

# Browser side: same interface, no client, nothing loaded from another host.
NOOP = (
	"(()=>{frappe.telemetry={enabled:false,providers:[],capture(){},disable(){},can_enable(){return false}}})();\n"
)
telemetry_js = bundle("telemetry.bundle.*.js")
sentry_js = bundle("sentry.bundle.*.js")
telemetry_js.write_text(NOOP)
sentry_js.write_text("")
for f in (telemetry_js, sentry_js):
	Path(f"{f}.map").unlink(missing_ok=True)

# --- 2. Names and links -----------------------------------------------------------------

edit(
	FRAPPE / "templates/base.html",
	("<!-- Built on Frappe. https://frappeframework.com/ -->\n", ""),
	('\t<meta name="generator" content="frappe">\n', ""),
	("/assets/frappe/images/frappe-favicon.svg", "/assets/erpnext/nerp/nerp-icon.svg"),
)
edit(FRAPPE / "www/printview.html", ('\t<meta name="generator" content="frappe">\n', ""))
desk_html = FRAPPE / "www/desk.html"
desk_html.write_text(
	desk_html.read_text().replace("/assets/frappe/images/frappe-favicon.svg", "/assets/erpnext/nerp/nerp-icon.svg")
)
edit(
	FRAPPE / "templates/emails/auth_email.html",
	("https://frappe.io", "https://12nexus.net/products/nerp"),
	("{{ brand_name or 'Frappe' }}", "{{ brand_name or 'nERP' }}"),
	('src="/assets/frappe/images/frappe-wordmark.png" alt="Frappe"', 'src="/assets/erpnext/pwa/icon-192.png" alt="nERP"'),
)
edit(
	FRAPPE / "templates/emails/standard.html",
	("https://frappeframework.com", "https://12nexus.net/products/nerp"),
	("/assets/frappe/images/frappe-framework-logo.svg", "/assets/erpnext/pwa/icon-192.png"),
)
login = FRAPPE / "www/login.py"
login.write_text(login.read_text().replace('_("Frappe")', '"nERP"'))

# Update pop-up: still checks and still tells system managers, in nERP's name.
edit(
	FRAPPE / "utils/change_log.py",
	(
		"""<a href='https://github.com/{app.org_name}/{app.app_name}/releases/tag/v{app.available_version}'
							target="_blank">
							v{app.available_version}
						</a> {security_msg}<br>""",
		"""v{app.available_version} {security_msg}<br>""",
	),
	(
		"""security_msg = f\"\"\"( <a href='https://github.com/{app.org_name}/{app.app_name}/security/advisories'
						 target='_blank'>{security_msg}</a> )\"\"\"""",
		"""security_msg = f"({security_msg})\"""",
	),
	("<b>{app.title}</b>:", """<b>{"nERP" if app.app_name == "erpnext" else "nERP platform"}</b>:"""),
)

# The support menu item. (Labels inside the built bundles are reworded through
# translations/en.csv; adverts for sister products are switched off in erpnext/nerp.py.)
page_js = FRAPPE / "desk/page/desktop/desktop.js"
edit(
	page_js,
	('"Frappe Support"', '"nERP Support"'),
	("https://support.frappe.io/help", "https://12nexus.net/contact"),
)

# Stock logo files: anything still pointing at them shows nERP's mark.
NERP = BENCH / "apps/erpnext/erpnext/public"
ICON, SYSTEM = (NERP / "nerp" / n for n in ("nerp-icon.svg", "nerp-system.svg"))
PNG = NERP / "pwa/icon-192.png"
for name, source in (
	("frappe-framework-logo.svg", SYSTEM),
	("frappe-favicon.svg", ICON),
	("frappe-comp-logo.svg", ICON),
	("frappe-framework-logo.png", PNG),
	("frappe-logo.png", PNG),
	("frappe-wordmark.png", PNG),
	("framework.png", PNG),
):
	(FRAPPE / "public/images" / name).write_bytes(source.read_bytes())
for name, source in (
	("erpnext-favicon.svg", ICON),
	("erpnext-logo.svg", ICON),
	("erpnext-logo.png", PNG),
	("erpnext-logo-blue.png", PNG),
):
	(NERP / "images" / name).write_bytes(source.read_bytes())

# --- Check ------------------------------------------------------------------------------

for f in list(DIST.glob("*.js")) + list((FRAPPE / "utils").rglob("*.py")):
	if f.name.startswith("test_"):
		continue
	if re.search(r"pulse\.m\.frappe\.cloud|pulse_client\.js", f.read_text(errors="ignore")):
		sys.exit(f"{f}: telemetry address still present")
print("nERP patches applied")
