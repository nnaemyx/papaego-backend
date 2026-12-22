/**
 * XE.com Currency Rate Provider
 * ─────────────────────────────────────────────────────────────────────────────
 * Fetches live fiat FX rates from XE.com for all non-stablecoin currencies
 * (USD, GBP, EUR, RMB/CNY, AED, CAD, etc.).
 * Stablecoins (USDT, USDC) are handled separately by Monierate.
 * ─────────────────────────────────────────────────────────────────────────────
 */

export interface XeRateResult {
    baseCurrency: string;
    quoteCurrency: string;
    bid: number;
    ask: number;
    mid: number;
    rateType: string;
    direction: "BASE_PER_QUOTE" | "QUOTE_PER_BASE";
    fetchedAt: Date;
    validUntil: Date;
    isStub: boolean;
    raw?: any;
}

const CACHE_TTL_MS = 60_000; // 60 seconds
const pairCache = new Map<string, { rate: number; fetchedAt: number }>();

function toXeCode(currency: string): string {
    const code = currency.toUpperCase();
    // XE uses CNY for Chinese Yuan / Renminbi
    return code === "RMB" ? "CNY" : code;
}

async function fetchFromXeWeb(fromCode: string, toCode: string): Promise<number> {
    const url = `https://www.xe.com/currencyconverter/convert/?Amount=1&From=${encodeURIComponent(fromCode)}&To=${encodeURIComponent(toCode)}`;
    const res = await fetch(url, {
        method: "GET",
        headers: {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        },
        signal: AbortSignal.timeout(10_000),
    });

    if (!res.ok) {
        throw new Error(`XE.com HTTP ${res.status}`);
    }

    const html = await res.text();
    const pattern = new RegExp(`1\\s+${fromCode}\\s*=\\s*([0-9,]+\\.[0-9]+)`, "i");
    const match = html.match(pattern);
    if (!match) {
        throw new Error(`XE.com rate pattern not found for ${fromCode}/${toCode}`);
    }

    const numeric = parseFloat(match[1].replace(/,/g, ""));
    if (!Number.isFinite(numeric) || numeric <= 0) {
        throw new Error(`XE.com parsed invalid rate for ${fromCode}/${toCode}: ${match[1]}`);
    }
    return numeric;
}

async function fetchFallbackOpenEr(fromCode: string, toCode: string): Promise<number> {
    const res = await fetch(`https://open.er-api.com/v6/latest/${encodeURIComponent(fromCode)}`, {
        signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
        throw new Error(`open.er-api.com HTTP ${res.status}`);
    }
    const json: any = await res.json();
    const rate = Number(json?.rates?.[toCode]);
    if (!rate || !Number.isFinite(rate) || rate <= 0) {
        throw new Error(`open.er-api.com missing rate for ${fromCode}/${toCode}`);
    }
    return rate;
}

/**
 * Fetch live rate for `baseCurrency / quoteCurrency` (how many `baseCurrency` per 1 `quoteCurrency`, e.g. NGN/USD).
 */
export async function getXeRate(
    baseCurrency: string,
    quoteCurrency: string
): Promise<XeRateResult> {
    const base = baseCurrency.toUpperCase();
    const quote = quoteCurrency.toUpperCase();
    const xeFrom = toXeCode(quote);
    const xeTo = toXeCode(base);
    const cacheKey = `${xeFrom}->${xeTo}`;

    const cached = pairCache.get(cacheKey);
    const now = Date.now();
    let mid: number;
    let source = "XE_COM";

    if (cached && now - cached.fetchedAt < CACHE_TTL_MS) {
        mid = cached.rate;
    } else {
        try {
            mid = await fetchFromXeWeb(xeFrom, xeTo);
        } catch (xeErr: any) {
            console.warn(`⚠️  [XE.com] Primary fetch failed for ${cacheKey} (${xeErr.message}), trying open.er-api.com fallback`);
            mid = await fetchFallbackOpenEr(xeFrom, xeTo);
            source = "XE_FALLBACK_ER_API";
        }
        mid = parseFloat(mid.toFixed(4));
        pairCache.set(cacheKey, { rate: mid, fetchedAt: now });
    }

    const fetchedAt = new Date(cached?.fetchedAt || now);
    const validUntil = new Date((cached?.fetchedAt || now) + CACHE_TTL_MS);

    return {
        baseCurrency: base,
        quoteCurrency: quote,
        bid: mid,
        ask: mid,
        mid,
        rateType: source,
        direction: "BASE_PER_QUOTE",
        fetchedAt,
        validUntil,
        isStub: false,
        raw: { source, xeFrom, xeTo, rate: mid },
    };
}
