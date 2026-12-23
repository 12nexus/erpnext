// nERP desk branding that CSS and translations cannot reach: Help > About and help links.
// "Open-source licences" leads to the notices and source link that the licences of the
// software inside nERP require (www/licences.html). Keep that link.
frappe.provide("frappe.ui.misc");
frappe.provide("frappe.help");
frappe.help.help_links = {};

frappe.ui.misc.about = function () {
	const dialog = new frappe.ui.Dialog({ title: __("About nERP") });
	$(dialog.body).html(`
		<div class="nerp-about">
			<img src="/assets/erpnext/nerp/nerp-logo.svg" alt="nERP by 12Nexus">
			<p>${__("Your company's books and operations in one place, with an AI finance assistant.")}</p>
			<p class="nerp-version"></p>
			<p><a href="https://12nexus.net/products/nerp" target="_blank" rel="noopener">12nexus.net/products/nerp</a></p>
			<div class="nerp-legal">&copy; 12Nexus &middot;
				<a href="/licences" target="_blank">${__("Open-source licences")}</a></div>
		</div>`);
	dialog.show();
	frappe.call("frappe.utils.change_log.get_versions").then(({ message }) => {
		const version = message?.erpnext?.version;
		if (version) $(dialog.body).find(".nerp-version").text(`${__("Version")} 1.0 (${__("build")} ${version})`);
	});
};
