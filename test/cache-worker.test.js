/*eslint-disable no-undef */
const PriceProviderBase = require('../src/providers/price-provider-base')
const PriceData = require('../src/models/price-data')
const ExchangerateApiProvider = require('../src/providers/exchangerate-api-provider')

const second = 1000
const minute = 60 * second
const T = Date.parse('2026-01-05T12:00:00Z')

class CachedProvider extends PriceProviderBase {
    static #count = 0

    constructor(load, options) {
        super(`cached-${++CachedProvider.#count}`, 'key', null, {loadPriceDataFn: load, interval: 5 * minute, ...options})
    }
}

const table = volume => ({prices: {EUR: new PriceData({price: BigInt(volume), source: 'test', ts: 0})}, fixingDate: Date.now()})
const clock = () => new Date().toISOString().slice(11, 19)
const take = duration => new Promise(resolve => setTimeout(resolve, duration))
const ask = provider => provider.getTradesData(Math.floor(Date.now() / 1000), 1000)

function startAt(time) {
    jest.useFakeTimers({now: T + time})
}

beforeEach(() => {
    for (const level of ['debug', 'warn', 'error'])
        jest.spyOn(console, level).mockImplementation(() => {})
})

afterEach(() => {
    PriceProviderBase.disposeAll()
    jest.useRealTimers()
    jest.restoreAllMocks()
})

describe('when a cached table is loaded', () => {
    async function loadTimes(start, options, duration) {
        startAt(start)
        const times = []
        new CachedProvider(() => {
            times.push(clock())
            return Promise.resolve(table(1))
        }, options)
        await jest.advanceTimersByTimeAsync(duration)
        return times
    }

    test('at the start, then 5 s after each period begins', async () => {
        expect(await loadTimes(minute, {}, 10 * minute)).toEqual(['12:01:00', '12:05:05', '12:10:05'])
    })

    test('at the delay of the provider when it has one', async () => {
        expect(await loadTimes(minute, {delay: 10 * second}, 10 * minute)).toEqual(['12:01:00', '12:05:10', '12:10:10'])
    })

    test('again at the delay when the provider started between the beginning of a period and its delay', async () => {
        expect(await loadTimes(4 * second, {delay: 10 * second}, 6 * minute)).toEqual(['12:00:04', '12:00:10', '12:05:10'])
    })

    test('once per period, also when the timer fires a little before its time', async () => {
        startAt(minute)
        const times = []
        new CachedProvider(() => {
            times.push(clock())
            return Promise.resolve(table(1))
        }, {delay: 10 * second})
        await jest.advanceTimersByTimeAsync(second)
        jest.setSystemTime(Date.now() - 3)
        await jest.advanceTimersByTimeAsync(5 * minute)
        expect(times).toEqual(['12:01:00', '12:05:09'])
    })

    test('exchangerate is loaded 10 s after each five minutes', async () => {
        startAt(minute)
        const times = []
        jest.spyOn(PriceProviderBase, 'makeRequest').mockImplementation(() => {
            times.push(clock())
            return Promise.resolve({data: {result: 'success', time_last_update_unix: Math.floor(Date.now() / 1000), conversion_rates: {EUR: 0.9}}})
        })
        new ExchangerateApiProvider('key')
        await jest.advanceTimersByTimeAsync(10 * minute)
        expect(times).toEqual(['12:01:00', '12:05:10', '12:10:10'])
    })
})

describe('when prices are asked for while the table is loading', () => {
    let provider
    let loads
    let secondLoad

    beforeEach(async () => {
        startAt(minute)
        loads = 0
        provider = new CachedProvider(() => {
            loads++
            return loads === 1 ? Promise.resolve(table(1)) : secondLoad()
        }, {delay: 10 * second})
        await jest.advanceTimersByTimeAsync(4 * minute + 10 * second) //12:05:10, the second load begins
        expect(loads).toBe(2)
        await jest.advanceTimersByTimeAsync(5 * second) //12:05:15
    })

    async function answer(after) {
        let result
        ask(provider).then(data => {
            result = {volume: data.EUR.volume, at: clock()}
        })
        await jest.advanceTimersByTimeAsync(after)
        return result
    }

    describe('and the load ends in time', () => {
        beforeAll(() => {
            secondLoad = async () => {
                await take(8 * second)
                return table(2)
            }
        })

        test('the answer waits for it and has the new table', async () => {
            expect(await answer(20 * second)).toEqual({volume: 2n, at: '12:05:18'})
        })
    })

    describe('and the load fails', () => {
        beforeAll(() => {
            secondLoad = async () => {
                await take(8 * second)
                throw new Error('HTTP 500')
            }
        })

        test('the answer has the table held before', async () => {
            expect(await answer(20 * second)).toEqual({volume: 1n, at: '12:05:18'})
        })
    })

    describe('and the load does not end', () => {
        beforeAll(() => {
            secondLoad = () => new Promise(() => {})
        })

        test('the answer has the table held before, after 10 s', async () => {
            expect(await answer(20 * second)).toEqual({volume: 1n, at: '12:05:25'})
        })
    })

    describe('and the load has ended already', () => {
        beforeAll(() => {
            secondLoad = () => Promise.resolve(table(2))
        })

        test('the answer comes at once', async () => {
            expect(await answer(0)).toEqual({volume: 2n, at: '12:05:15'})
        })
    })
})

test('the first prices after a start wait for the first load', async () => {
    startAt(14 * second)
    const provider = new CachedProvider(async () => {
        await take(2 * second)
        return table(1)
    })
    const prices = ask(provider)
    await jest.advanceTimersByTimeAsync(2 * second)
    expect((await prices).EUR.volume).toBe(1n)
})
