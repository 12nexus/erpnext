"""Installable web app (PWA) support for the ERPNext desk.

Serves the web app manifest and the service worker from the site root so the
service worker can control the whole origin. Branding can be overridden per
site in site_config.json:

    "pwa": {"name": "12Nexus Accounts", "short_name": "Accounts", "start_url": "/app/accounting"}
"""

import json

import frappe
from werkzeug.wrappers import Response

ICON_BASE = "/assets/erpnext/pwa"

DEFAULTS = {
	"name": "ERPNext Accounts",
	"short_name": "Accounts",
	"description": "Accounts, finance dashboard and finance assistant",
	"start_url": "/app/accounting",
	"theme_color": "#ffffff",
	"background_color": "#ffffff",
}

SERVICE_WORKER = """
// Network-first service worker. Only static assets are cached; API calls and
// documents always go to the server so the books are never shown stale.
const CACHE = "erpnext-pwa-v1";
const OFFLINE_URL = "/assets/erpnext/pwa/offline.html";

self.addEventListener("install", (event) => {
	event.waitUntil(caches.open(CACHE).then((cache) => cache.add(OFFLINE_URL)));
	self.skipWaiting();
});

self.addEventListener("activate", (event) => {
	event.waitUntil(
		caches.keys().then((keys) =>
			Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key)))
		)
	);
	self.clients.claim();
});

self.addEventListener("fetch", (event) => {
	const request = event.request;
	if (request.method !== "GET") return;
	const url = new URL(request.url);
	if (url.origin !== self.location.origin) return;

	if (request.mode === "navigate") {
		event.respondWith(fetch(request).catch(() => caches.match(OFFLINE_URL)));
		return;
	}

	if (url.pathname.startsWith("/assets/")) {
		event.respondWith(
			fetch(request)
				.then((response) => {
					if (response.ok) {
						const copy = response.clone();
						caches.open(CACHE).then((cache) => cache.put(request, copy));
					}
					return response;
				})
				.catch(() => caches.match(request))
		);
	}
});
"""


def get_manifest():
	conf = {**DEFAULTS, **(frappe.conf.get("pwa") or {})}
	return {
		"id": "/app",
		"name": conf["name"],
		"short_name": conf["short_name"],
		"description": conf["description"],
		"start_url": conf["start_url"],
		"scope": "/",
		"display": "standalone",
		"orientation": "any",
		"theme_color": conf["theme_color"],
		"background_color": conf["background_color"],
		"icons": [
			{"src": f"{ICON_BASE}/icon-192.png", "sizes": "192x192", "type": "image/png", "purpose": "any"},
			{"src": f"{ICON_BASE}/icon-512.png", "sizes": "512x512", "type": "image/png", "purpose": "any"},
			{
				"src": f"{ICON_BASE}/icon-maskable-512.png",
				"sizes": "512x512",
				"type": "image/png",
				"purpose": "maskable",
			},
		],
		"shortcuts": [
			{"name": "Finance Assistant", "short_name": "Assistant", "url": "/app/finance-assistant"},
			{"name": "Finance Dashboard", "short_name": "Dashboard", "url": "/app/finance"},
			{"name": "New Journal Entry", "short_name": "Journal", "url": "/app/journal-entry/new"},
			{"name": "General Ledger", "short_name": "Ledger", "url": "/app/query-report/General Ledger"},
		],
	}


class PWARenderer:
	"""Page renderer (hooks.page_renderer) for /manifest.webmanifest and /sw.js."""

	ROUTES = ("manifest.webmanifest", "sw.js")

	def __init__(self, path, http_status_code=None):
		self.path = (path or "").strip("/")
		self.http_status_code = http_status_code or 200

	def can_render(self):
		return self.path in self.ROUTES

	def render(self):
		if self.path == "sw.js":
			response = Response(SERVICE_WORKER, content_type="text/javascript; charset=utf-8")
			response.headers["Service-Worker-Allowed"] = "/"
		else:
			response = Response(json.dumps(get_manifest()), content_type="application/manifest+json")
		response.headers["Cache-Control"] = "no-cache"
		return response
