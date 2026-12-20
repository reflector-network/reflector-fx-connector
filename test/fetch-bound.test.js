const ForexPriceProvider = require('../src/index')
const RequestError = require('../src/providers/request-error')

const {collectTradesData} = ForexPriceProvider
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const cached = () => ({name: 'cached', getTradesData: jest.fn().mockResolvedValue({EUR: {volume: 1}})})
const failing = (name, details, afterMs = 0) => ({
    name,
    getTradesData: jest.fn(async () => {
        await sleep(afterMs)
        throw new RequestError('h', details)
    })
})

describe('forex fetch bound', () => {
    let warn
    beforeEach(() => {
        warn = jest.spyOn(console, 'warn').mockImplementation(() => {})
    })
    afterEach(() => jest.restoreAllMocks())

    test('a request that got no answer is not tried again, and cached rows are not held back', async () => {
        const slow = failing('slow', {code: 'ERR_CANCELED'}, 50)
        const started = Date.now()
        const result = await collectTradesData([cached(), slow], 1, 1000, {assets: ['EUR'], period: 1}, 1000)
        expect(Date.now() - started).toBeLessThan(400)
        expect(result[0]).toEqual({EUR: {volume: 1}})
        expect(result[1]).toEqual([])
        expect(slow.getTradesData).toHaveBeenCalledTimes(1)
    })

    test.each(['ECONNABORTED', 'ETIMEDOUT'])('%s is not tried again', async code => {
        const provider = failing('p', {code})
        await collectTradesData([provider], 1, 1000, {}, 5000)
        expect(provider.getTradesData).toHaveBeenCalledTimes(1)
    })

    test.each([{status: 503}, {code: 'ECONNRESET'}])('%j is tried three times', async details => {
        const provider = failing('p', details)
        await collectTradesData([provider], 1, 1000, {}, 5000)
        expect(provider.getTradesData).toHaveBeenCalledTimes(3)
    })

    test('a provider that never answers is left out at the limit with one warning', async () => {
        const hanging = {name: 'hang', getTradesData: jest.fn(() => new Promise(() => {}))}
        const started = Date.now()
        const result = await collectTradesData([cached(), hanging], 1, 1000, {}, 300)
        const elapsed = Date.now() - started
        expect(elapsed).toBeGreaterThanOrEqual(290)
        expect(elapsed).toBeLessThan(400)
        expect(result[0]).toEqual({EUR: {volume: 1}})
        expect(result[1]).toEqual([])
        const limitWarnings = warn.mock.calls.filter(([entry]) => entry.limitMs === 300)
        expect(limitWarnings).toHaveLength(1)
        expect(limitWarnings[0][0].provider).toBe('hang')
        expect(limitWarnings[0][0].msg).toMatch(/limit/)
    })

    test('rows that arrived before the limit are kept, a late answer changes nothing', async () => {
        let release
        const late = {name: 'late', getTradesData: jest.fn(() => new Promise(resolve => { release = resolve }))}
        const mid = {name: 'mid', getTradesData: jest.fn(async () => { await sleep(250); return {USD: 2} })}
        const result = await collectTradesData([cached(), mid, late], 1, 1000, {}, 300)
        const snapshot = JSON.stringify(result)
        expect(result[0]).toEqual({EUR: {volume: 1}})
        expect(result[1]).toEqual({USD: 2})
        expect(result[2]).toEqual([])
        release({GBP: 3})
        await sleep(20)
        expect(JSON.stringify(result)).toBe(snapshot)
    })

    test('no retry starts past the limit', async () => {
        const provider = failing('p', {status: 503}, 150)
        await collectTradesData([provider], 1, 1000, {}, 300)
        const calls = provider.getTradesData.mock.calls.length
        await sleep(700)
        expect(provider.getTradesData.mock.calls.length).toBe(calls)
        expect(calls).toBeLessThan(3)
    })
})
