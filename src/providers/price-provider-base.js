/*eslint-disable class-methods-use-this */
const https = require('https')
const http = require('http')
const {default: axios} = require('axios')
const PriceData = require('../models/price-data')
const {normalizeTimestamp} = require('../utils')
const RequestError = require('./request-error')

//egress limits shared by every request: a total deadline, a body cap, no redirects
const maxDeadline = 10000
const maxBodyBytes = 5 * 1024 * 1024
const defaultAgentOptions = {keepAlive: true, maxSockets: 50, noDelay: true}

//only a 2xx is a success; used for both the client defaults and the per-request options so a provider cannot loosen it
const acceptedStatus = status => status >= 200 && status < 300

const requestedUrls = new Map()

//a dedicated client, so the process-global axios defaults stay untouched and no other package can undo the limits
const client = axios.create({
    httpAgent: new http.Agent(defaultAgentOptions),
    httpsAgent: new https.Agent(defaultAgentOptions),
    maxRedirects: 0,
    maxContentLength: maxBodyBytes,
    maxBodyLength: maxBodyBytes,
    validateStatus: acceptedStatus
})

/**
 * @param {number} index - current index
 * @param {number} length - list length
 * @returns {number}
 */
function getRotatedIndex(index, length) {
    return (index + 1) % length
}

const cache = new Map()
const timeoutHandles = new Map()
const disposedProviders = new Set()
//the load of each cached provider that is running now
const runningLoads = new Map()

//a fixing older than this, relative to the requested tick, is withheld so a frozen upstream shows as "no data"
const defaultMaxAge = 5 * 24 * 60 * 60 * 1000

/**
 * @param {string} providerName - provider name
 * @param {Object.<string, PriceData>} prices - prices keyed by symbol
 * @param {number} timestamp - normalised worker timestamp the snapshot belongs to
 * @param {number} fixingDate - upstream fixing date in milliseconds, 0 before the first load
 */
function setCacheData(providerName, prices, timestamp, fixingDate) {
    if (!providerName || !prices || typeof timestamp !== 'number' || timestamp < 0 || !Number.isFinite(fixingDate) || fixingDate < 0)
        throw new Error('Invalid parameters for setCacheData')
    cache.set(providerName, {prices, timestamp, fixingDate})
}

/**
 * @param {string} providerName - provider name
 * @param {number} timestamp - requested tick in seconds
 * @param {number} maxAge - maximum fixing age in milliseconds
 * @returns {Object.<string, PriceData>|undefined} prices re-stamped with the tick, an empty map when stale or not loaded yet, undefined when the provider has no cache
 */
function tryGetCachedData(providerName, timestamp, maxAge) {
    const cachedData = cache.get(providerName)
    if (!cachedData)
        return
    if (!cachedData.fixingDate)
        return {}
    const age = timestamp * 1000 - cachedData.fixingDate
    if (age > maxAge) {
        console.debug({msg: 'Fixing is too old for the requested tick', provider: providerName, fixingDate: new Date(cachedData.fixingDate).toISOString(), timestamp, maxAge})
        return {}
    }
    //clone and update timestamp
    return Object.entries(cachedData.prices).reduce((acc, [symbol, priceData]) => {
        acc[symbol] = new PriceData({
            price: priceData.volume,
            source: priceData.source,
            ts: timestamp
        })
        return acc
    }, {})
}
/**
 * when a cached table is loaded, in milliseconds after its period begins, unless the provider has a delay of its own
 */
const syncDelay = 5 * 1000
//a timer can fire a little before its time by the clock; such a load still belongs to the period it was set for
const timerTolerance = 1000
//the longest time an answer waits for a running load, in milliseconds; after it the table held before is used
const loadWaitLimit = 10 * 1000

/**
 * @param {Promise<any>} promise - promise to wait for
 * @param {number} limitMs - the longest time to wait
 * @returns {Promise<void>} resolves when the promise has settled or the limit has passed
 */
function settleWithin(promise, limitMs) {
    return new Promise(resolve => {
        const timer = setTimeout(resolve, limitMs)
        const done = () => {
            clearTimeout(timer)
            resolve()
        }
        promise.then(done, done)
    })
}

/**
 * Run a worker function periodically to load price data and cache it.
 * @param {string} providerName - Name of the provider
 * @param {Function} workerFn - resolves to {prices, fixingDate}
 * @param {string} api - API key for the provider
 * @param {string} secret - Secret key for the provider
 * @param {number} [interval] - Timeout in milliseconds for the worker function. Defaults to 1 hour.
 * @param {number} [delay] - when the table is loaded, in milliseconds after each interval begins
 * @returns {Promise<void>}
 */
async function runWorker(providerName, workerFn, api, secret, interval = 60 * 60 * 1000, delay = syncDelay) {
    if (disposedProviders.has(providerName))
        return
    let timeout
    try {

        //the last interval whose load was due
        const normalizedTs = normalizeTimestamp(Date.now() - delay + timerTolerance, interval)
        const cachedData = cache.get(providerName)
        console.debug({msg: 'Running cache worker', provider: providerName, cachedTimestamp: cachedData?.timestamp, normalizedTs})
        if (cachedData && cachedData.timestamp === normalizedTs) {
            //assign timeout before returning; otherwise the finally below schedules at 0ms and busy-loops
            timeout = Math.max(normalizedTs + interval + delay - Date.now(), 1000)
            return //data already cached for this timestamp
        }
        const {prices, fixingDate} = await workerFn(api, secret)
        if (disposedProviders.has(providerName))
            return //disposed during fetch
        console.debug({msg: 'Cache worker completed', provider: providerName, fixingDate: new Date(fixingDate).toISOString()})
        //add to cache
        setCacheData(providerName, prices, normalizedTs, fixingDate)
        timeout = Math.max(normalizedTs + interval + delay - Date.now(), 1000)
    } catch (err) {
        console.error({msg: 'Error getting trade data', provider: providerName, error: err.message})
        timeout = 60 * 1000 //retry in 1 minute
    } finally {
        if (!disposedProviders.has(providerName)) {
            const handle = setTimeout(() => {
                startLoad(providerName, workerFn, api, secret, interval, delay)
            }, timeout)
            timeoutHandles.set(providerName, handle)
        }
    }
}

/**
 * Run the cache worker once and keep its promise while it runs, so an answer can wait for the table being loaded.
 * @param {string} providerName - Name of the provider
 * @param {...any} args - the other arguments of `runWorker`
 * @returns {Promise<void>}
 */
function startLoad(providerName, ...args) {
    const load = runWorker(providerName, ...args).finally(() => {
        if (runningLoads.get(providerName) === load)
            runningLoads.delete(providerName)
    })
    runningLoads.set(providerName, load)
    return load
}

/**
 * @param {string} [gatewayUrl] - gateway url, or undefined for a direct request
 * @returns {string|null} gateway host for logs; never throws and never carries credentials
 */
function gatewayHost(gatewayUrl) {
    if (!gatewayUrl)
        return null
    try {
        return new URL(gatewayUrl).host
    } catch (e) {
        return 'invalid-gateway'
    }
}

/**
 * Judges one entry of the operator's configured list. The direct route is never judged here: it is not a configured
 * entry, `setGateway` injects it after this filter has run. An `undefined` that arrived from the caller - a literal
 * `[undefined]`, or an array hole the spread turns into one - is therefore rejected like any other non-string
 * instead of being read as the opt-in local host and sending the request direct.
 * @param {any} gatewayUrl - configured gateway entry
 * @returns {string|null} why the entry cannot be used, or null when it can; the entry itself is never echoed back
 */
function gatewayRejectionReason(gatewayUrl) {
    if (typeof gatewayUrl !== 'string') //undefined and null included: neither of them names a route
        return `not-a-string (${typeof gatewayUrl})`
    let parsed
    try {
        parsed = new URL(gatewayUrl)
    } catch (e) {
        return 'unparseable'
    }
    return parsed.host ? null : 'no-host'
}

/**
 * @param {any} gatewayUrl - configured gateway entry
 * @returns {boolean} true when the entry is usable, so an unusable one never reaches the gateway list
 */
function isUsableGateway(gatewayUrl) {
    return gatewayRejectionReason(gatewayUrl) === null
}

/**
 * @returns {boolean} true when gateways were configured and none of them is usable: there is no route left, and a
 * direct request would reveal the node ip to the upstream, which is the one thing the gateways exist to prevent
 */
function hasNoUsableGateway() {
    return Array.isArray(PriceProviderBase.gatewayUrls) && PriceProviderBase.gatewayUrls.length === 0
}

class PriceProviderBase {
    /**
     * @param {string} name - Name of the provider
     * @param {string} apiKey - API key for the provider
     * @param {string} secret - Secret key for the provider
     * @param {{loadPriceDataFn: Function, interval: number, delay: number, maxAge: number}} [cacheWorkerOptions] - cache worker: loader resolving to {prices, fixingDate}, refresh interval, time of the load after each interval begins, maximum fixing age
     */
    constructor(name, apiKey, secret, cacheWorkerOptions) {
        if (this.constructor === PriceProviderBase)
            throw new Error('PriceProviderBase is an abstract class and cannot be instantiated')
        this.name = name
        this.apiKey = apiKey
        this.secret = secret
        this.__maxAge = cacheWorkerOptions?.maxAge ?? defaultMaxAge
        this.cacheLoaded = Promise.resolve()
        if (cacheWorkerOptions) {
            if (cache.has(this.name) && !disposedProviders.has(this.name))
                return //worker already running
            //clear any prior disposed state so the worker restarts on re-construction
            disposedProviders.delete(this.name)
            //initialize cache
            setCacheData(this.name, {}, 0, 0)
            //run worker to load price data; the promise settles after the first attempt
            const {loadPriceDataFn, interval, delay} = cacheWorkerOptions
            this.cacheLoaded = startLoad(this.name, loadPriceDataFn, this.apiKey, this.secret, interval, delay)
        }
    }

    /**
     * Stop the cache worker for this provider and clear its pending timer.
     * The last-fetched cache entry is retained so getTradesData can still serve it.
     */
    dispose() {
        disposedProviders.add(this.name)
        const handle = timeoutHandles.get(this.name)
        if (handle) {
            clearTimeout(handle)
            timeoutHandles.delete(this.name)
        }
    }

    /**
     * Stop all cache workers and clear all pending timers. Mainly useful for test teardown.
     */
    static disposeAll() {
        for (const [providerName, handle] of timeoutHandles) {
            clearTimeout(handle)
            disposedProviders.add(providerName)
        }
        timeoutHandles.clear()
    }

    /**
     * Records one of three states in `gatewayUrls`, and only the first of them may issue a direct request.
     * `null` - no gateways configured, so direct is the only route.
     * A non-empty list - at least one usable gateway: every request goes through a gateway, and direct is used only
     * when `useCurrentProvider` put it in the list and the rotation picks that slot.
     * An empty list - gateways configured and none of them usable: no route at all, so requests fail instead of
     * revealing the node ip to the upstream.
     * @param {string|string[]} gatewayConnectionSting - configured gateway urls
     * @param {string} validationKey - value of the x-gateway-validation header
     * @param {boolean} [useCurrentProvider] - route through the local host as well, as one explicitly chosen route;
     * this is the only thing that puts the direct route in the list
     */
    static setGateway(gatewayConnectionSting, validationKey, useCurrentProvider) {
        if (!gatewayConnectionSting) {
            PriceProviderBase.gatewayUrls = null
            PriceProviderBase.validationKey = null
            return
        }

        if (!Array.isArray(gatewayConnectionSting))
            gatewayConnectionSting = [gatewayConnectionSting]

        const configured = [...gatewayConnectionSting]
        //an empty list is "no gateways configured", not a configuration that failed: reflector-node synthesises
        //{urls: []} the first time a node boots without a gateways.json (src/domain/settings-manager.js:92-96) and
        //hands that straight to setGateway, so fail-closing here would leave every freshly provisioned node unable
        //to fetch any data at all
        if (configured.length === 0) {
            PriceProviderBase.gatewayUrls = null
            PriceProviderBase.validationKey = null
            return
        }
        //an unusable entry would throw out of every log line, so drop it here and never name it
        const gateways = configured.filter(isUsableGateway)

        if (gateways.length === 0) {
            //fail closed: going direct would expose the node ip, which is the one thing the gateways exist to prevent
            const reasons = configured.map((gateway, index) => `#${index}: ${gatewayRejectionReason(gateway)}`)
            console.error({msg: 'Every configured gateway is unusable; requests will fail instead of going direct', configured: configured.length, reasons})
            PriceProviderBase.gatewayUrls = []
            PriceProviderBase.validationKey = null
            return
        }

        if (gateways.length !== configured.length)
            console.warn({msg: 'Ignored unparseable gateway urls', ignored: configured.length - gateways.length, kept: gateways.length})

        //the only undefined that can reach the list: it is added after the configured entries were validated and
        //after the fail-closed return, so a caller-supplied undefined can never pass for the opt-in local host
        if (useCurrentProvider) //add current server as one more chosen route, never as a fall-back
            gateways.unshift(undefined)

        PriceProviderBase.gatewayUrls = gateways
        PriceProviderBase.validationKey = validationKey
    }

    static getGatewayUrl(url) {
        const gateways = PriceProviderBase.gatewayUrls
        //an empty list is the fail-closed state; makeRequest refuses the request before it gets here
        if (!gateways || gateways.length === 0) //no proxies
            return undefined

        if (gateways.length === 1) //single gateway, no need to rotate
            return gateways[0]

        const host = new URL(url).host
        if (!requestedUrls.has(host)) {//first request to the host. Assign first gateway
            requestedUrls.set(host, 0)
            return gateways[0]
        }
        const index = requestedUrls.get(host)
        const newIndex = getRotatedIndex(index, gateways.length)
        requestedUrls.set(host, newIndex)
        return gateways[newIndex]
    }

    /**
     * Total deadline applied to every request, in milliseconds; a provider's own timeout is capped at it.
     * @type {number}
     */
    static maxDeadline = maxDeadline

    /**
     * Maximum age of a cached fixing relative to the requested tick, in milliseconds, unless the provider overrides it.
     * @type {number}
     */
    static defaultMaxAge = defaultMaxAge

    /**
     * Settles after the first cache load attempt of the instance that started the worker; an instance created
     * while the worker is already running gets an already-resolved promise.
     * @type {Promise<void>}
     */
    cacheLoaded

    /**
     * @type {string}
     * @readonly
     */
    base = ''

    /**
     * @type {string}
     * @readonly
     */
    name = ''

    /**
     * @type {string}
     * @protected
     */

    apiKey
    /**
     * @type {string}
     * @protected
     */
    secret

    /**
     * A provider with a cached table answers from it. While that table is being loaded the answer waits for the load, up to
     * `loadWaitLimit`.
     * @param {number} timestamp - timestamp in seconds
     * @param {number} [timeout] - request timeout in milliseconds. Default is 3000ms
     * @param {{assets: string[], period: number}} [options] - the requested assets and the slot length in minutes;
     * providers that return every currency they have ignore them
     * @returns {Promise<Object.<string, PriceData>[]|null>} Returns PriceData array for current timestamp
     */
    getTradesData(timestamp, timeout = 3000, options = undefined) {
        if (!Number.isFinite(timestamp) || timestamp <= 0)
            throw new Error('Invalid timestamp')
        const read = () => tryGetCachedData(this.name, timestamp, this.__maxAge) ?? this.__getTradeData(timestamp, timeout, options)
        const load = runningLoads.get(this.name)
        if (load)
            return settleWithin(load, loadWaitLimit).then(read)
        return Promise.resolve(read())
    }

    /**
     * @param {number} timestamp - timestamp in seconds
     * @param {number} timeout - request timeout in milliseconds
     * @param {{assets: string[], period: number}} [options] - the requested assets and the slot length in minutes
     * @returns {Promise<Object.<string, PriceData>[]|null>}
     * @abstract
     * @protected
     */
    //eslint-disable-next-line no-unused-vars
    __getTradeData(timestamp, timeout, options) {
        throw new Error('Not implemented')
    }

    /**
     * Issues one request over the rotated gateway, or directly when no gateways are configured. It never retries a
     * failed gateway request directly: that would show the node's ip to the upstream, so a failure here means the
     * tick loses this provider's data.
     * @param {string} url - request url
     * @param {any} [options] - axios request options; `timeout` is capped at `maxDeadline`
     * @returns {Promise<any>} axios response with a 2xx status
     * @throws {RequestError} on any transport or HTTP failure, or `ERR_NO_GATEWAY` when the gateways are configured
     * and none of them is usable
     * @static
     */
    static async makeRequest(url, options = {}) {
        let targetHost
        try {
            targetHost = new URL(url).host
        } catch (e) {
            throw new RequestError('invalid-url', {code: 'ERR_INVALID_URL'})
        }
        if (hasNoUsableGateway()) //fail closed before any transport call; setGateway already logged why
            throw new RequestError(targetHost, {code: RequestError.noRouteCode})
        const requested = Number(options?.timeout)
        const deadline = Math.min(requested > 0 ? requested : maxDeadline, maxDeadline)
        const gatewayUrl = PriceProviderBase.getGatewayUrl(url)
        let headers = options?.headers
        if (gatewayUrl) {
            url = `${gatewayUrl}/gateway?url=${encodeURIComponent(url)}`
            headers = {...headers, 'x-gateway-validation': PriceProviderBase.validationKey}
        }
        const requestOptions = {
            ...options,
            headers,
            url,
            timeout: deadline,
            signal: options?.signal ? AbortSignal.any([AbortSignal.timeout(deadline), options.signal]) : AbortSignal.timeout(deadline),
            maxRedirects: 0,
            maxContentLength: maxBodyBytes,
            maxBodyLength: maxBodyBytes,
            validateStatus: acceptedStatus
        }
        const start = Date.now()
        try {
            const response = await client.request(requestOptions)
            const durationMs = Date.now() - start
            if (durationMs > 1000)
                console.debug({msg: 'Slow request', host: targetHost, gateway: gatewayHost(gatewayUrl), durationMs})
            return response
        } catch (err) {
            const error = new RequestError(targetHost, {status: err.response?.status, code: err.code})
            console.warn({msg: 'Request failed', host: targetHost, gateway: gatewayHost(gatewayUrl), status: error.status, code: error.code, durationMs: Date.now() - start})
            throw error
        }
    }
}

module.exports = PriceProviderBase