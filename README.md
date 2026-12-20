# @reflector/reflector-fx-connector

Foreign-exchange rates for the Reflector oracle, quoted against USD. Sources: ECB and NBP (no key; one fixing per business day, cached hourly), exchangerate-api (key; cached every five minutes), apilayer, abstractapi and forexrateapi (key; fetched live), and twelvedata (key; one-minute bars).

A source name the connector does not know is skipped with an `Unknown source` warning, logged once per process.

## Twelve Data

`twelvedata` (`sources: {twelvedata: {apiKey}}`) reads one-minute bars of Twelve Data's composite feed. The key travels in the `Authorization` header, never in a URL.

- **One call per tick.** A single `time_series` request asks for every requested asset (a comma-separated `symbol` list); Twelve Data charges one credit per symbol, so a node with 24 assets uses 24 credits a minute. Its free plan (8 a minute) is not enough; Grow (55+) is.
- **The bar read for a slot** is the last one at or before the minute that ends one minute before the slot does (`end_date`, `outputsize=1`, UTC). Twelve Data publishes a closed minute 15–40 s after it ends, later than the node's fetch at +15 s, so the minute that just closed is not readable yet; the one before it is final, and every node reads the same bar. Its close is the price.
- **Direction.** EUR, GBP, AUD, NZD and the metals (XAU, XAG, XPT, XPD) are read as `XXX/USD`; every other asset as `USD/XXX`, inverted, because that quote keeps more significant digits.
- **Metals are per troy ounce.** `XAU/USD` is Twelve Data's "spot price per troy ounce of gold", the unit every other source here uses (NBP's gram price is multiplied by 31.1034768; apilayer quotes per ounce). The gram symbols (`GAU/USD`, `XAGg/USD`) are never read.
- **No data** for an asset when its series reports an error, its bar is more than an hour older than the minute it stands for, its date cannot be read, or its close is zero. An error for the whole request (key, credits) fails the call.
- **Every operator must use the same plan.** Twelve Data says forex access depends on the subscription; nodes on different plans could read different bars and split the vote.
- **Licence.** Grow is for internal use. Publishing the data needs Twelve Data's external display or distribution terms; settle that before enabling it on a cluster.

## Freshness

Cached fixings carry their upstream date (ECB `TIME_PERIOD`, NBP table A `effectiveDate`, exchangerate `time_last_update_unix`). A request for a tick more than the provider's maximum age after the fixing gets no data instead of a stale rate: 5 days for ECB and NBP (fixings are aged from midnight UTC of their publication day, so a Friday fixing still serves a Tuesday after a Monday holiday), 26 hours for exchangerate. NBP table B currencies are published weekly and can therefore be up to a week older than the table A anchor.

ECB and NBP are loaded when the provider starts and then 5 s after each full hour, exchangerate 10 s after each full five minutes: its new table is dated about a second after them and can be read a few seconds later. While a table is being loaded, an answer waits for it, 10 s at most, and then uses the table held before. So nodes that ask 15 s after the minute all get the new table. The times are part of the consensus contract: every node of a cluster must run the same version.

## Requests

`PriceProviderBase.makeRequest` applies a 10 s total deadline (a provider's own timeout is capped), a 5 MiB body cap, no redirects and 2xx-only; failures throw `RequestError` (`host`, `status`, `code`, `retryable`) and logs never include URLs, query strings or headers. A provider cannot loosen these limits: per-request `maxRedirects`, `maxContentLength`, `maxBodyLength` and `validateStatus` are overridden. A failure after a 2xx status (a connection dropped mid-body) is retryable; TLS certificate failures are not. A request that got no answer within its 10 s deadline is not tried again in the same call; refused or reset connections, 429 and 5xx are still tried up to three times. A provider therefore costs about 10 s when it does not answer, and the whole `getPriceData` call returns within 20 s with the rows that have answered (a provider still running at 20 s is left out with a warning). The `timeout` the node passes is a per-request value this connector caps at 10 s, not a budget for the whole call. `reflector-node` bounds each `getPriceData` call from outside (at least 90 s, `getPriceFetchTimeout` in `src/domain/prices/trades-manager.js`): it stops waiting and drops a late answer, but cannot abort the call.

### Gateways

`setGateway(urls, validationKey, useCurrentProvider)` puts the connector into one of three states, and only the first of them issues a direct request:

- **No gateways configured** (`null`, `undefined` or an empty list): every request goes direct. An explicitly empty list counts as unconfigured rather than failed, because `reflector-node` writes `{urls: []}` the first time a node boots without a `gateways.json`.
- **At least one usable gateway**: one gateway per request, rotated round-robin per upstream host, with the `x-gateway-validation` header. Only that one gateway is tried — there is no walk over the remaining entries — and a request that fails over its gateway is not retried directly; the provider returns no data for that tick instead. `useCurrentProvider` puts the local host in the rotation as one more route of its own; that is a choice by the operator, not a fall-back, and it is the only thing that can put a direct route in the rotation — an `undefined` arriving in the configured list is rejected like any other non-string.
- **Gateways configured and none of them usable**: no route at all. An entry is usable only when it is a string that parses to a URL with a host, so `null`, `undefined`, an array hole, a number, an object, an array, a boolean, an empty or whitespace-only string and a url with no host (`mailto:`, `data:`, `foo:bar`) are all rejected; the log reason distinguishes them (`not-a-string (undefined)`, `not-a-string (object)`, `unparseable`, `no-host`). `setGateway` logs an error naming how many were configured and why each was dropped — never the entries themselves — and every request then fails with `RequestError` code `ERR_NO_GATEWAY` before any transport call.

`reflector-node` wires `setGateway` on the exchanges connector only, and that is by design: this connector reaches its upstreams directly. These states are therefore reachable here through a direct caller, not through the node.

Because only the rotated gateway is tried, the outcome of a request depends on rotation state whenever the gateway set is partially broken. Measured over `[healthy gateway, refused gateway]`, six requests to the same upstream host: a caller starting at rotation phase 0 got `OK, FAIL, OK, FAIL, OK, FAIL` and a caller one step further on got `FAIL, OK, FAIL, OK, FAIL, OK` — identical configuration, different data. For a direct caller that is a property to plan around; it would be a consensus divergence if this connector were ever wired into a node cluster, which it is not.

## Contract with reflector-node

`getPriceData({assets, baseAsset: 'USD', from, period, count, options})` returns `count` slots of `assets.length` arrays and populates only the last slot: a fixing is one sample per tick, not a candle series. `timestamp` is accepted as a deprecated alias of `from`. Providers receive the requested assets and the slot length (`getTradesData(timestamp, timeout, {assets, period})`, `period` in minutes); those that return every currency they have ignore them.

## Tests

- `npm test`: offline (`nock` fixtures and a local HTTP server).
- `npm run test:integration`: live upstreams; `APILAYER_API_KEY` must be set for the apilayer suite. The twelvedata suite uses Twelve Data's public demo key (EUR/USD and USD/JPY only) unless `TWELVEDATA_API_KEY` is set.

