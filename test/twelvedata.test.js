/*eslint-disable no-undef */
const nock = require('nock')
const ForexPriceProvider = require('../src')
const TwelveDataProvider = require('../src/providers/twelvedata-provider')
const RequestError = require('../src/providers/request-error')
const PriceProviderBase = require('../src/providers/price-provider-base')

const host = 'https://api.twelvedata.com'
const apiKey = 'test-key'
const scale = 10n ** 14n

//a slot start (seconds) on a whole minute; the bar read for a one-minute slot starts a minute earlier
const slot = Date.UTC(2026, 10, 11, 17, 20) / 1000
const target = '2026-11-11 17:19:00'

function bar(datetime, close) {
    return {datetime, open: close, high: close, low: close, close}
}

function series(symbol, values) {
    return {meta: {symbol, interval: '1min'}, values, status: 'ok'}
}

describe('TwelveDataProvider', () => {
    afterEach(() => {
        nock.cleanAll()
    })

    afterAll(() => {
        PriceProviderBase.disposeAll()
    })

    test('reads the last bar at or before the minute before the slot, for every asset in one call', async () => {
        let query
        const scope = nock(host, {reqheaders: {authorization: `apikey ${apiKey}`}})
            .get('/time_series')
            .query(q => {
                query = q
                return true
            })
            .reply(200, {
                'EUR/USD': series('EUR/USD', [bar(target, '1.1087')]),
                'USD/JPY': series('USD/JPY', [bar(target, '159.93729')])
            })
        const provider = new TwelveDataProvider(apiKey)
        const data = await provider.getTradesData(slot, 5000, {assets: ['EUR', 'JPY'], period: 1})
        expect(scope.isDone()).toBe(true)
        expect(query).toEqual({
            symbol: 'EUR/USD,USD/JPY',
            interval: '1min',
            outputsize: '1',
            end_date: target,
            timezone: 'UTC'
        })
        expect(data.EUR.volume).toBe(110870000000000n)
        expect(data.EUR.quoteVolume).toBe(scale)
        expect(data.EUR.source).toBe('twelvedata')
        expect(data.JPY.volume).toBe(scale * scale / 15993729000000000n) //USD/JPY inverted to USD per JPY
    })

    test('never puts the key in the url', async () => {
        let path
        nock(host)
            .get('/time_series')
            .query(true)
            .reply(function () {
                path = this.req.path
                return [200, series('EUR/USD', [bar(target, '1.1087')])]
            })
        await new TwelveDataProvider(apiKey).getTradesData(slot, 5000, {assets: ['EUR'], period: 1})
        expect(path).not.toContain(apiKey)
    })

    test('reads a single-symbol answer, which is not keyed by symbol', async () => {
        nock(host)
            .get('/time_series')
            .query(true)
            .reply(200, series('USD/MXN', [bar(target, '18.5')]))
        const data = await new TwelveDataProvider(apiKey).getTradesData(slot, 5000, {assets: ['MXN'], period: 1})
        expect(Object.keys(data)).toEqual(['MXN'])
        expect(data.MXN.volume).toBe(scale * scale / 1850000000000000n)
    })

    test('quotes gold, silver and the usual majors against USD and the rest as USD/XXX', async () => {
        let query
        nock(host)
            .get('/time_series')
            .query(q => {
                query = q
                return true
            })
            .reply(200, {})
        await new TwelveDataProvider(apiKey).getTradesData(slot, 5000, {assets: ['XAU', 'XAG', 'GBP', 'AUD', 'NZD', 'KES', 'VES'], period: 1})
        expect(query.symbol).toBe('XAU/USD,XAG/USD,GBP/USD,AUD/USD,NZD/USD,USD/KES,USD/VES')
    })

    test('reads gold and silver as quoted, in USD per troy ounce like the other sources', async () => {
        nock(host)
            .get('/time_series')
            .query(true)
            .reply(200, {
                'XAU/USD': series('XAU/USD', [bar(target, '3738.71118')]),
                'XAG/USD': series('XAG/USD', [bar(target, '48.1234')])
            })
        const data = await new TwelveDataProvider(apiKey).getTradesData(slot, 5000, {assets: ['XAU', 'XAG'], period: 1})
        expect(data.XAU.volume).toBe(373871118000000000n)
        expect(data.XAG.volume).toBe(4812340000000000n)
    })

    test('reads the minute two before the end of a longer slot', async () => {
        let query
        nock(host)
            .get('/time_series')
            .query(q => {
                query = q
                return true
            })
            .reply(200, series('EUR/USD', []))
        await new TwelveDataProvider(apiKey).getTradesData(slot, 5000, {assets: ['EUR'], period: 5})
        expect(query.end_date).toBe('2026-11-11 17:23:00')
    })

    test('skips a symbol the batch answered with an error and keeps the others', async () => {
        nock(host)
            .get('/time_series')
            .query(true)
            .reply(200, {
                'EUR/USD': series('EUR/USD', [bar(target, '1.1087')]),
                'USD/CDF': {code: 400, message: '**symbol** not found', status: 'error'}
            })
        const data = await new TwelveDataProvider(apiKey).getTradesData(slot, 5000, {assets: ['EUR', 'CDF'], period: 1})
        expect(Object.keys(data)).toEqual(['EUR'])
    })

    test('skips a bar more than an hour older than the minute it stands for', async () => {
        nock(host)
            .get('/time_series')
            .query(true)
            .reply(200, {
                'EUR/USD': series('EUR/USD', [bar('2026-11-11 16:19:00', '1.1087')]),
                'USD/KES': series('USD/KES', [bar('2026-11-11 16:18:59', '129.8')])
            })
        const data = await new TwelveDataProvider(apiKey).getTradesData(slot, 5000, {assets: ['EUR', 'KES'], period: 1})
        expect(Object.keys(data)).toEqual(['EUR'])
    })

    test('skips a bar dated after the minute it stands for, an unreadable date and a zero close', async () => {
        nock(host)
            .get('/time_series')
            .query(true)
            .reply(200, {
                'EUR/USD': series('EUR/USD', [bar('2026-11-11 17:20:00', '1.1087')]),
                'GBP/USD': series('GBP/USD', [bar('yesterday', '1.34')]),
                'USD/JPY': series('USD/JPY', [bar(target, '0')]),
                'USD/MXN': series('USD/MXN', [bar(target, '18.5')])
            })
        const data = await new TwelveDataProvider(apiKey).getTradesData(slot, 5000, {assets: ['EUR', 'GBP', 'JPY', 'MXN'], period: 1})
        expect(Object.keys(data)).toEqual(['MXN'])
    })

    test('fails the call on an error answer for the whole request, without the key in the message', async () => {
        nock(host)
            .get('/time_series')
            .query(true)
            .reply(200, {code: 429, message: 'You have run out of API credits for the current minute.', status: 'error'})
        const promise = new TwelveDataProvider(apiKey).getTradesData(slot, 5000, {assets: ['EUR', 'JPY'], period: 1})
        await expect(promise).rejects.toThrow('twelvedata: 429 You have run out of API credits for the current minute.')
    })

    test('reports an http failure as a RequestError', async () => {
        jest.spyOn(console, 'warn').mockImplementation(() => {})
        nock(host)
            .get('/time_series')
            .query(true)
            .reply(401, {code: 401, message: '**apikey** parameter is incorrect', status: 'error'})
        const promise = new TwelveDataProvider(apiKey).getTradesData(slot, 5000, {assets: ['EUR'], period: 1})
        await expect(promise).rejects.toBeInstanceOf(RequestError)
        console.warn.mockRestore()
    })

    test('requires an api key and the assets to read', async () => {
        await expect(new TwelveDataProvider().getTradesData(slot, 5000, {assets: ['EUR'], period: 1}))
            .rejects.toThrow('API key is required for twelvedata')
        await expect(new TwelveDataProvider(apiKey).getTradesData(slot, 5000))
            .rejects.toThrow('Assets are required for twelvedata')
    })

    test('makes no request when only USD is asked for', async () => {
        const data = await new TwelveDataProvider(apiKey).getTradesData(slot, 5000, {assets: ['USD'], period: 1})
        expect(data).toEqual({})
    })
})

describe('index with twelvedata', () => {
    afterEach(() => {
        nock.cleanAll()
    })

    test('hands the requested assets to the provider and fills the last slot', async () => {
        let query
        nock(host)
            .get('/time_series')
            .query(q => {
                query = q
                return true
            })
            .reply(200, {
                'EUR/USD': series('EUR/USD', [bar('2026-11-11 17:21:00', '1.1087')]),
                'USD/JPY': series('USD/JPY', [bar('2026-11-11 17:21:00', '159.93729')])
            })
        const result = await new ForexPriceProvider().getPriceData({
            assets: ['EUR', 'JPY'],
            baseAsset: 'USD',
            from: slot,
            period: 60,
            count: 3,
            options: {sources: {twelvedata: {apiKey}}, timeout: 5000}
        })
        //the last of three one-minute slots starts at slot + 2 min, so its bar is the minute before that
        expect(query.end_date).toBe('2026-11-11 17:21:00')
        expect(result).toHaveLength(3)
        expect(result[2][0].map(d => d.source)).toEqual(['twelvedata'])
        expect(result[2][1][0].volume).toBe(scale * scale / 15993729000000000n)
        expect(result[0]).toEqual([[], []])
    })
})
