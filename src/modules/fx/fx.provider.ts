/**
 * @deprecated Use getOneLiquidityRate() from exchange-rate/oneliquidity.provider.ts instead.
 * This module uses open.er-api.com (free daily-update rates) and is being phased out
 * in favour of the OneLiquidity live feed via the exchange-rate module.
 */
export interface FxProvider {
    getRate(
        base: string,
        quote: string,
        country: string
    ): Promise<number>;
}

import { getMonierateRate } from "../exchange-rate/monierate.provider";

export class RealFxProvider implements FxProvider {
    async getRate(base: string, quote: string, country: string): Promise<number> {
        try {
            const res = await getMonierateRate(base, quote);
            return res.mid;
        } catch (error) {
            console.error("FX Provider Error:", error);
            throw new Error(
                `FX rate unavailable for ${base}/${quote} from Monierate.`
            );
        }
    }
}


