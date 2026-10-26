// Makes the desk installable: links the web app manifest and registers the
// service worker served from the site root (see erpnext/pwa.py).
(function () {
	const head = document.head;
	const add = (tag, attrs) => {
		const selector = `${tag}[${Object.entries(attrs)[0][0]}="${Object.entries(attrs)[0][1]}"]`;
		if (head.querySelector(selector)) return;
		const el = document.createElement(tag);
		Object.entries(attrs).forEach(([key, value]) => el.setAttribute(key, value));
		head.appendChild(el);
	};

	add("link", { rel: "manifest", href: "/manifest.webmanifest" });
	add("link", { rel: "apple-touch-icon", href: "/assets/erpnext/pwa/apple-touch-icon.png" });
	add("meta", { name: "theme-color", content: "#ffffff" });
	add("meta", { name: "mobile-web-app-capable", content: "yes" });
	add("meta", { name: "apple-mobile-web-app-capable", content: "yes" });

	if ("serviceWorker" in navigator) {
		window.addEventListener("load", () => {
			navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch((err) => {
				console.warn("Service worker registration failed", err);
			});
		});
	}
})();
