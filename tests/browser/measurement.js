'use strict';

// A Playwright page.route(), even one matching only an external hostname,
// pauses *every* Chromium request in the test runner. Large uploads then
// hold up unrelated HTTP latency probes. Keep the timed paths in Chromium.
async function measurementNetwork(page) {
    const session = await page.context().newCDPSession(page);
    await session.send('Network.enable', { maxPostDataSize: 1 });
    await session.send('Network.setCacheDisabled', { cacheDisabled: true });
    await session.send('Network.setBlockedURLs', { urls: ['https://unpkg.com/*', 'https://*.basemaps.cartocdn.com/*'] });
    return session;
}

async function openMeasurementPage(page, session, url) {
    // Chromium can stall parallel script loads under network emulation.
    // Apply the link limits after load and before the first test request.
    await page.goto(url);
    await session.send('Network.emulateNetworkConditions', {
        offline: false, latency: 5, downloadThroughput: 10000000, uploadThroughput: 2000000
    });
}

// The smoke server also supports larger transfers for the UI tests. Narrow
// only its metadata for bounded tests and leave uploads, downloads and RTT
// probes untouched. The page fetches metadata on load and again on start.
async function boundedMeasurement(page, url, { packets = false, rejectUpgrade = false } = {}) {
    const response = await page.request.get('/meta');
    if (!response.ok()) throw new Error(`Metadata request failed with HTTP ${response.status()}`);
    const meta = await response.json();
    meta.maxTransferBytes = 1_000_000;
    meta.maxConcurrentTransfersPerClient = 2;
    if (!packets) meta.packetLossFrameVersion = 0;
    if (rejectUpgrade) meta.measurementCapabilities.webSocketPingPath = '/__ws-disabled';
    const session = await measurementNetwork(page);
    const body = Buffer.from(JSON.stringify(meta)).toString('base64');
    session.on('Fetch.requestPaused', ({ requestId }) => session.send('Fetch.fulfillRequest', {
        requestId, responseCode: 200, body,
        responseHeaders: [{ name: 'Content-Type', value: 'application/json' }]
    }));
    await session.send('Fetch.enable', { patterns: [{ urlPattern: response.url(), requestStage: 'Request' }] });
    await openMeasurementPage(page, session, url);
    return session;
}

module.exports = { measurementNetwork, openMeasurementPage, boundedMeasurement };
