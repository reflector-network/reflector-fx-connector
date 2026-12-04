const PriceData = require('../models/price-data')
const {priceToBigInt} = PriceData
const {calcCrossPrice, PRICE_SCALE} = require('../utils')
const PriceProviderBase = require('./price-provider-base')

const baseApiUrl = 'https://api.twelvedata.com'

const TWELVEDATA_NAME = 'twelvedata'

//quoted as XXX/USD by the market; every other asset is read as USD/XXX, whose quote keeps more significant digits
const quotedAgainstUsd = new Set(['EUR', 'GBP', 'AUD', 'NZD', 'XAU', 'XAG', 'XPT', 'XPD'])

//a closed minute is published 15-40 s after it ends, after the node's fetch at +15 s; the minute before it is final for
//every node, so a slot is read from the bar that ends a minute before the slot does
const publicationLag = 60

//a bar further behind the minute it stands for is a series that stopped updating, not a price
const maxBarAge = 60 * 60

/**
 * @param {string} asset - asset code
 * @returns {string} Twelve Data symbol
 */
function getSymbol(asset) {
    return quotedAgainstUsd.has(asset) ? `${asset}/USD` : `USD/${asset}`
}

/**
 * @param {number} timestamp - unix time in seconds
 * @returns {string} `YYYY-MM-DD HH:MM:SS` in UTC, the form Twelve Data dates take
 */
function formatDate(timestamp) {
    return new Date(timestamp * 1000).toISOString().slice(0, 19).replace('T', ' ')
}

/**
 * @param {string} datetime - `YYYY-MM-DD HH:MM:SS` in UTC
 * @returns {number} unix time in seconds, NaN when unreadable
 */
function parseDate(datetime) {
    if (typeof datetime !== 'string' || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(datetime))
        return NaN
    return Date.parse(`${datetime.replace(' ', 'T')}Z`) / 1000
}

/**
 * @param {any} data - Twelve Data answer
 * @param {string} message - fallback message
 * @returns {Error}
 */
function upstreamError(data, message) {
    return new Error(`${TWELVEDATA_NAME}: ${data?.code ?? ''} ${data?.message ?? message}`.replace(/\s+/g, ' ').trim())
}

//Twelve Data: one-minute bars of a composite feed (liquidity providers, prime brokers, central banks)
class TwelveDataProvider extends PriceProviderBase {
    constructor(apiKey, secret) {
        super(TWELVEDATA_NAME, apiKey, secret)
    }

    async __getTradeData(timestamp, timeout, options) {
        if (!this.apiKey)
            throw new Error('API key is required for twelvedata')
        const {assets, period = 1} = options || {}
        if (!Array.isArray(assets))
            throw new Error('Assets are required for twelvedata')
        const symbols = new Map()
        for (const asset of assets)
            if (asset !== 'USD')
                symbols.set(getSymbol(asset), asset)
        if (symbols.size === 0)
            return {}

        //the bar that ends a minute before the slot does, so every node reads a bar that is already final
        const target = timestamp + period * 60 - publicationLag - 60
        const query = [
            `symbol=${encodeURIComponent([...symbols.keys()].join(','))}`,
            'interval=1min',
            'outputsize=1',
            `end_date=${encodeURIComponent(formatDate(target))}`,
            'timezone=UTC'
        ].join('&')
        //the key goes in a header, so it is never part of a url
        const response = await PriceProviderBase.makeRequest(`${baseApiUrl}/time_series?${query}`, {
            timeout,
            headers: {Authorization: `apikey ${this.apiKey}`}
        })
        const data = response?.data
        if (!data || typeof data !== 'object')
            throw upstreamError(null, 'unreadable answer')
        //an error for the request as a whole (key, credits); a batch reports a symbol it cannot serve under that symbol
        if (data.status === 'error')
            throw upstreamError(data, 'error')
        //a request for one symbol is answered with that symbol's series itself, a batch with series keyed by symbol
        const bySymbol = symbols.size === 1 ? {[symbols.keys().next().value]: data} : data

        const result = {}
        for (const [symbol, asset] of symbols) {
            const series = bySymbol[symbol]
            if (series?.status !== 'ok' || !Array.isArray(series.values))
                continue
            const bar = series.values[0]
            const barTime = parseDate(bar?.datetime)
            if (!Number.isFinite(barTime) || barTime > target || target - barTime > maxBarAge)
                continue
            const close = priceToBigInt(bar.close)
            if (close <= 0n)
                continue
            const price = quotedAgainstUsd.has(asset) ? close : calcCrossPrice(close, PRICE_SCALE)
            result[asset] = new PriceData({price, source: this.name, ts: timestamp})
        }
        return result
    }
}

module.exports = TwelveDataProvider
