// Exchange rates against PKR for a given date, so the assistant can compare
// the rate Payoneer (or a bank) gave with what the market paid that day.
//
// - Open market (kerb / exchange companies) and interbank rates come from
//   forex.pk, which publishes both by date. On a weekend or holiday it returns
//   the last day the market published, and says which day that was.
// - The global mid-market rate comes from the free fawazahmed0 currency API.
//
// Past dates never change, so they are cached on disk; today is cached briefly.

import fs from "node:fs";
import path from "node:path";

const UA = "Mozilla/5.0 (12Nexus finance assistant)";
const TODAY_TTL_MS = 30 * 60 * 1000;
const TIMEOUT_MS = 20000;

function cacheDir() {
	const dir = path.join(process.env.DATA_DIR || path.resolve("data"), "rates");
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	return dir;
}

async function cached(key, isToday, load) {
	const file = path.join(cacheDir(), `${key}.json`);
	try {
		const { at, data } = JSON.parse(fs.readFileSync(file, "utf8"));
		if (!isToday || Date.now() - at < TODAY_TTL_MS) return data;
	} catch {
		// not cached yet
	}
	const data = await load();
	fs.writeFileSync(file, JSON.stringify({ at: Date.now(), data }), { mode: 0o600 });
	return data;
}

const clean = (html) =>
	html
		.replace(/<[^>]+>|&nbsp;/gi, " ")
		.replace(/&amp;/g, "&")
		.replace(/\s+/g, " ")
		.trim();

const num = (s) => (s && /^-?[\d.]+$/.test(s) ? Number(s) : null);

// Table rows look like: name | symbol | buying | selling | change vs previous day
function parseForexPk(html) {
	const rates = {};
	for (const [, row] of html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
		const cells = [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => clean(m[1]));
		const [name, symbol, buying, selling, change] = cells;
		if (!/^[A-Z]{3}(-(TT|DD))?$/.test(symbol || "") || num(buying) === null) continue;
		rates[symbol] = { name, buying: num(buying), selling: num(selling), change_vs_previous_day: num(change) };
	}
	const asOn = html.match(/As on\s*([^<]+?)\s*</i);
	return { as_on: asOn ? clean(asOn[1]) : null, rates };
}

async function fetchText(url, body) {
	const res = await fetch(url, {
		method: body ? "POST" : "GET",
		headers: { "User-Agent": UA, ...(body ? { "Content-Type": "application/x-www-form-urlencoded" } : {}) },
		body: body ? new URLSearchParams(body).toString() : undefined,
		signal: AbortSignal.timeout(TIMEOUT_MS),
	});
	if (!res.ok) throw new Error(`${url} answered ${res.status}`);
	return res.text();
}

function forexPk(kind, date, isToday) {
	const [year, month, day] = date.split("-").map(Number);
	const page = kind === "open_market" ? "open-rates.php" : "inter-rates.php";
	return cached(`forexpk-${kind}-${date}`, isToday, async () => {
		const html = await fetchText(`https://www.forex.pk/${page}`, { day, month, year });
		return parseForexPk(html);
	});
}

function midMarket(date, isToday) {
	const tag = isToday ? "latest" : date;
	return cached(`mid-${date}`, isToday, async () => {
		const urls = [
			`https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@${tag}/v1/currencies/pkr.json`,
			`https://${tag}.currency-api.pages.dev/v1/currencies/pkr.json`,
		];
		let lastErr;
		for (const url of urls) {
			try {
				const data = JSON.parse(await fetchText(url));
				return { date: data.date, per_pkr: data.pkr };
			} catch (err) {
				lastErr = err;
			}
		}
		throw lastErr;
	});
}

async function settle(promise) {
	try {
		return { ok: true, value: await promise };
	} catch (err) {
		return { ok: false, error: err.message || String(err) };
	}
}

/**
 * Rates in PKR per 1 unit of each currency on `date` (YYYY-MM-DD, Pakistan time).
 * Open market buying = what an exchange company pays you for the currency;
 * selling = what it charges you for it.
 */
export async function exchangeRates({ date, currencies }) {
	const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Karachi" });
	date = date || today;
	if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("date must be YYYY-MM-DD");
	if (date > today) throw new Error(`No rates for a future date (today is ${today})`);
	const isToday = date === today;
	const wanted = (currencies?.length ? currencies : ["USD"]).map((c) => c.trim().toUpperCase());

	const [open, inter, mid] = await Promise.all([
		settle(forexPk("open_market", date, isToday)),
		settle(forexPk("interbank", date, isToday)),
		settle(midMarket(date, isToday)),
	]);

	const out = {
		requested_date: date,
		unit: "PKR per 1 unit of the currency",
		sources: {
			open_market: open.ok
				? `forex.pk open market, as on ${open.value.as_on || "unknown"} (weekends/holidays show the last published day)`
				: `unavailable: ${open.error}`,
			interbank: inter.ok ? "forex.pk interbank (indicative, same day lookup)" : `unavailable: ${inter.error}`,
			mid_market: mid.ok ? `global mid-market (fawazahmed0 currency API), date ${mid.value.date}` : `unavailable: ${mid.error}`,
		},
		rates: {},
	};
	for (const cur of wanted) {
		const row = {};
		const o = open.ok && open.value.rates[cur];
		if (o) row.open_market = { buying: o.buying, selling: o.selling, change_vs_previous_day: o.change_vs_previous_day };
		const tt = open.ok && open.value.rates[`${cur}-TT`];
		if (tt) row.open_market_tt_remittance = { buying: tt.buying, selling: tt.selling };
		const i = inter.ok && inter.value.rates[cur];
		if (i) row.interbank = { buying: i.buying, selling: i.selling };
		const perPkr = mid.ok && mid.value.per_pkr?.[cur.toLowerCase()];
		if (perPkr) row.mid_market = Math.round((1 / perPkr) * 10000) / 10000;
		out.rates[cur] = Object.keys(row).length ? row : "not published by any source for this date";
	}
	return out;
}
