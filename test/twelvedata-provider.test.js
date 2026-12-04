/*eslint-disable no-undef */
const TwelveDataProvider = require('../src/providers/twelvedata-provider')
const {getTimestamp} = require('./test-utils')

//live network test: the public demo key serves EUR/USD and USD/JPY only; set TWELVEDATA_API_KEY to read more
const apiKey = process.env.TWELVEDATA_API_KEY || 'demo'

describe('TwelveDataProvider', () => {
    const provider = new TwelveDataProvider(apiKey)

    it('reads the previous minute for EUR and JPY', async () => {
        const data = await provider.getTradesData(getTimestamp(), 10000, {assets: ['EUR', 'JPY'], period: 1})
        //USD per unit: EUR is quoted EUR/USD, JPY is read as USD/JPY and inverted
        expect(Number(data.EUR.volume) / 1e14).toBeGreaterThan(0.5)
        expect(Number(data.EUR.volume) / 1e14).toBeLessThan(2)
        expect(Number(data.JPY.volume) / 1e14).toBeGreaterThan(0.002)
        expect(Number(data.JPY.volume) / 1e14).toBeLessThan(0.02)
        expect(data.EUR.quoteVolume).toBe(10n ** 14n)
    })

    it('reads the same numbers for the same minute twice', async () => {
        const timestamp = getTimestamp() - 120
        const first = await provider.getTradesData(timestamp, 10000, {assets: ['EUR', 'JPY'], period: 1})
        const second = await provider.getTradesData(timestamp, 10000, {assets: ['EUR', 'JPY'], period: 1})
        expect(second.EUR.volume).toBe(first.EUR.volume)
        expect(second.JPY.volume).toBe(first.JPY.volume)
    })
})
