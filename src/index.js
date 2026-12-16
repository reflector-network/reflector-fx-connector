/*eslint-disable class-methods-use-this */
const AbstractApiProvider = require('./providers/abstract-api-provider')
const ApiLayerProvider = require('./providers/apilayer-provider')
const ECBPriceProvider = require('./providers/ecb-provider')
const ExchangerateApiProvider = require('./providers/exchangerate-api-provider')
const ForexRateApiProvider = require('./providers/forexrateapi-provider')
const NBPPriceProvider = require('./providers/nbp-provider')
const PriceProviderBase = require('./providers/price-provider-base')
const RequestError = require('./providers/request-error')
const TwelveDataProvider = require('./providers/twelvedata-provider')

/**
 * @typedef {import('./models/price-data')} TradeData
 * @typedef {import('./providers/price-provider-base')} PriceProviderBase
 */

/**
 * @typedef {TradeData[]} AssetTradeData
 * An array of trades from multiple sources for a single asset.
 */

/**
 * @typedef {AssetTradeData[]} TimestampTradeData
 * An array of asset trade data for a single timestamp.
 */

/**
 * @typedef {TimestampTradeData[]} AggregatedTradeData
 * An array of timestamped trade data for multiple assets.
 */

/**
 * @typedef {Object} FetchOptions
 * @property {Object.<string, {apiKey: string, secret:string}>} [sources] - list of sources to fetch data from
 * @property {number} [timeout] - request timeout
 */

const defaultFetchOptions = {sources: {'nbp': {}, 'ecb': {}}} //two that don't require an API key

/**
 * @typedef {Object} PriceData
 * @property {BigInt} volume - price scaled to 14 decimals
 * @property {BigInt} quoteVolume - synthetic denominator (10^14) so downstream VWAP recovers the price
 * @property {string} source
 */

//configured sources this connector does not know, already reported
const warnedUnknownSources = new Set()

/**
 * @param {string[]} sources - configured sources by name
 * @returns {PriceProviderBase[]}
 */
function getSupportedProviders(sources) {
    const providers = []
    for (const source of Object.keys(sources)) {
        switch (source) {
            case 'apilayer':
                providers.push(new ApiLayerProvider(sources[source].apiKey, sources[source].secret))
                break
            case 'nbp':
                providers.push(new NBPPriceProvider(sources[source].apiKey, sources[source].secret))
                break
            case 'ecb':
                providers.push(new ECBPriceProvider(sources[source].apiKey, sources[source].secret))
                break
            case 'abstractapi':
                providers.push(new AbstractApiProvider(sources[source].apiKey, sources[source].secret))
                break
            case 'exchangerate':
                providers.push(new ExchangerateApiProvider(sources[source].apiKey, sources[source].secret))
                break
            case 'forexrateapi':
                providers.push(new ForexRateApiProvider(sources[source].apiKey, sources[source].secret))
                break
            case 'twelvedata':
                providers.push(new TwelveDataProvider(sources[source].apiKey, sources[source].secret))
                break
            default:
                //a configuration that never changes by itself: one warning per process, not one per tick
                if (!warnedUnknownSources.has(source)) {
                    warnedUnknownSources.add(source)
                    console.warn({msg: 'Unknown source', source})
                }
        }
    }
    return providers
}

const maxAttempts = 3
const retryDelay = 200
//the whole getPriceData call returns within this time with the rows that have answered
const wholeCallLimit = 20000

/**
 * @param {number} ms - delay in milliseconds
 * @returns {Promise<void>}
 */
function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * Fetch one provider's data, retrying only failures that can succeed on retry (refused or reset connections, 429, 5xx)
 * with a linear back-off. Provider bugs, deterministic upstream answers and requests that got no answer within
 * their deadline are not retried, and no retry starts at or after `deadlineAt`.
 * @param {PriceProviderBase} provider - provider to query
 * @param {number} timestamp - tick timestamp in seconds
 * @param {number} timeout - per-request timeout in milliseconds
 * @param {{assets: string[], period: number}} [options] - the requested assets and the slot length in minutes
 * @param {number} [deadlineAt] - epoch milliseconds from which no retry starts
 * @returns {Promise<TradeData[]|[]>}
 */
async function fetchTradesData(provider, timestamp, timeout, options, deadlineAt = Infinity) {
    const errors = []
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
            const tradesData = await provider.getTradesData(timestamp, timeout, options)
            if (!tradesData) {
                console.debug({msg: 'No data from provider', provider: provider.name})
                return []
            }
            return tradesData
        } catch (error) {
            errors.push(error.message)
            if (!(error instanceof RequestError) || !error.retryable || error.timedOut || attempt === maxAttempts)
                break
            const delay = retryDelay * attempt
            if (Date.now() + delay >= deadlineAt)
                break
            await sleep(delay)
        }
    }
    console.warn({msg: 'Failed to get data from provider', provider: provider.name, errors})
    return []
}

/**
 * Fetch all providers at once and return when all have settled or `limitMs` has passed, whichever comes first.
 * A provider that has not settled by then gives `[]` and a late answer is ignored.
 * @param {PriceProviderBase[]} providers - providers to query
 * @param {number} timestamp - tick timestamp in seconds
 * @param {number} timeout - per-request timeout in milliseconds
 * @param {{assets: string[], period: number}} options - the requested assets and the slot length in minutes
 * @param {number} limitMs - the longest time to wait
 * @returns {Promise<object[]>} one entry per provider, in the order of `providers`
 */
function collectTradesData(providers, timestamp, timeout, options, limitMs) {
    return new Promise(resolve => {
        const results = providers.map(() => [])
        const settled = providers.map(() => false)
        const deadlineAt = Date.now() + limitMs
        let pending = providers.length
        let finished = false
        let timer = null
        const finish = () => {
            finished = true
            clearTimeout(timer)
            resolve(results)
        }
        if (pending === 0)
            return finish()
        timer = setTimeout(() => {
            if (finished)
                return
            providers.forEach((provider, index) => {
                if (!settled[index])
                    console.warn({msg: 'Provider did not answer within the limit and was left out', provider: provider.name, limitMs})
            })
            finish()
        }, limitMs)
        providers.forEach((provider, index) => {
            fetchTradesData(provider, timestamp, timeout, options, deadlineAt)
                .catch(() => [])
                .then(data => {
                    if (finished)
                        return
                    results[index] = data
                    settled[index] = true
                    if (--pending === 0)
                        finish()
                })
        })
    })
}

class ForexPriceProvider {
    /**
     * Gets aggregated prices from multiple providers
     * @param {string[]} assets - list of asset names
     * @param {string} baseAsset - base asset name
     * @param {number} from - tick timestamp UNIX in seconds (the name reflector-node uses)
     * @param {number} [timestamp] - deprecated alias of `from`
     * @param {number} period - timeframe in seconds
     * @param {number} count - number of candles to get before the timestamp
     * @param {FetchOptions} options - fetch options
     * @returns {Promise<AggregatedTradeData>} `count` slots of `assets.length` arrays; only the last slot is populated
     */
    async getPriceData({assets, baseAsset, from, timestamp, period, count, options = null}) {
        timestamp = from ?? timestamp
        if (!Number.isFinite(timestamp) || timestamp <= 0)
            throw new Error('Invalid timestamp')
        if (assets.length === 0)
            return []
        if (baseAsset !== 'USD')
            throw new Error('Only USD base asset is supported')
        if (period % 60 !== 0)
            throw new Error('Timeframe should be whole minutes')
        period = period / 60
        if (period > 60)
            throw new Error('Timeframe should be less than or equal to 60 minutes')

        const {sources, timeout} = {...defaultFetchOptions, ...options}

        const providers = getSupportedProviders(sources)
        const normalizedTradesTimestamp = timestamp + (period * 60 * (count - 1))
        const providersResult = await collectTradesData(providers, normalizedTradesTimestamp, timeout, {assets, period}, wholeCallLimit)
        const tradesData = Array.from({length: count}, () => Array.from({length: assets.length}, () => []))
        for (let assetIndex = 0; assetIndex < assets.length; assetIndex++) {
            const asset = assets[assetIndex]
            for (let providerIndex = 0; providerIndex < providers.length; providerIndex++) {
                const providerTradesData = providersResult[providerIndex]
                const priceData = providerTradesData[asset]
                if (!priceData)
                    continue
                tradesData[count - 1][assetIndex].push(providerTradesData[asset])
            }
        }

        return tradesData
    }

    setGateway(gatewayOptions, gatewayValidationKey, useCurrentProvider = false) {
        PriceProviderBase.setGateway(gatewayOptions, gatewayValidationKey, useCurrentProvider)
    }

    dispose() {
        PriceProviderBase.disposeAll()
    }
}

ForexPriceProvider.fetchTradesData = fetchTradesData //exposed for tests
ForexPriceProvider.collectTradesData = collectTradesData //exposed for tests

module.exports = ForexPriceProvider