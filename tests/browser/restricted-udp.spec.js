const { test, expect } = require('@playwright/test');
const { boundedMeasurement } = require('./measurement');

test.use({ launchOptions: {
    executablePath: process.env.NETSPEED_BROWSER || undefined,
    args: ['--allow-loopback-in-peer-connection', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp']
} });
test('empty ICE gathering keeps loss unavailable and explains the UDP requirement', async ({ page }) => {
    test.skip(process.env.NETSPEED_E2E_TURN !== '1', 'Requires embedded TURN');
    test.setTimeout(90000);
    const offers = [];
    page.on('request', request => {
        if (request.url().endsWith('/api/packet-test/offer')) offers.push(request.url());
    });
    await boundedMeasurement(page, '/', { packets: true });
    // Present the same UDP-only discovery response as a default daemon.
    await page.evaluate(() => {
        const request = window.fetch;
        window.fetch = async (...args) => {
            const response = await request(...args);
            if (new URL(response.url).pathname !== '/api/turn/credentials' || !response.ok) return response;
            const credentials = await response.json();
            delete credentials.tcpFallback;
            return Response.json(credentials);
        };
    });
    await page.locator('#startTestBtn').click();
    await expect(page.locator('#progressStatus')).toHaveText('Test complete', { timeout: 75000 });
    const result = JSON.parse(await page.locator('#rawEvidence').textContent());
    expect(result.packetLoss).toMatchObject({
        unavailable: true, sent: 0, received: 0, lossPercent: null,
        ice: { transports: ['udp'], timedOut: false, state: 'complete',
            errorCodes: [], relayEvents: 0, relayCandidates: 0 }
    });
    expect(result.summary.packetLossPercent).toBeNull();
    expect(result.packetLoss.ice.durationMs).toBeGreaterThanOrEqual(0);
    expect(offers).toEqual([]);
    await expect(page.locator('#measurementNotes')).toContainText('WebRTC UDP');
});

test('visible Chromium with overdue timers uses real TURN/TCP without scoring UDP loss', async ({ page }) => {
    test.skip(process.env.NETSPEED_E2E_TURN !== '1', 'Requires embedded TURN');
    test.setTimeout(90000);
    const offers = [];
    page.on('request', request => {
        if (request.url().endsWith('/api/packet-test/offer')) offers.push(request.url());
    });
    await boundedMeasurement(page, '/', { packets: true });
    await page.evaluate(() => {
        const app = window.NetspeedApp;
        Object.assign(app.SpeedTest.CONFIG, { packetLossPackets: 30, packetLossExtraWait: 500 });
        const later = window.setTimeout.bind(window);
        window.delays = 0;
        window.setTimeout = (fn, ms, ...args) => {
            if (ms === 25 && app.state.currentStage === 'upload') {
                window.delays++;
                ms = 1000;
            } else if (ms > 1350 && ms <= 1500) {
                ms += 1000;
            }
            return later(fn, ms, ...args);
        };
    });
    await page.locator('#startTestBtn').click();
    await expect(page.locator('#progressStatus')).toHaveText('Test complete', { timeout: 75000 });
    expect(await page.evaluate(() => document.visibilityState)).toBe('visible');
    expect(await page.evaluate(() => window.delays)).toBeGreaterThan(0);
    const result = JSON.parse(await page.locator('#rawEvidence').textContent());
    expect(result.stageOutcomes['loaded-latency'].counts.upload).toBe(5);
    for (const window of result.throughputSamples.filter(s => s.sampleKind === 'window')) {
        const drained = Math.max(...window.transfers.map(transfer => transfer.ts));
        expect(window.ts - drained).toBeLessThan(300);
    }
    expect(offers).toHaveLength(1);
    expect(result.packetLoss).toMatchObject({
        sent: 8, submitted: 8, connectivity: 'verified', path: 'turn-tcp', deliveryTransport: 'tcp', unavailable: true, lossPercent: null,
        transactionLossPercent: null, forwardLossPercent: null, reverseAcknowledgementLossPercent: null,
        ice: { transports: ['udp'], state: 'complete', relayCandidates: 0, errorCodes: [],
            tcpFallback: { transports: ['tcp'] } }
    });
    expect(result.packetLoss.ice.tcpFallback.relayCandidates).toBeGreaterThan(0);
    expect(result.packetLoss.received).toBeGreaterThan(0);
    expect(result.packetLoss.received).toBeLessThanOrEqual(result.packetLoss.acknowledgementsSent);
    expect(result.packetLoss.acknowledgementsSent).toBeLessThanOrEqual(result.packetLoss.forwardReceived);
    expect(result.dataChannelStats).toMatchObject({ localCandidateType: 'relay', relayProtocol: 'tcp' });
    expect(result.summary.packetLossPercent).toBeNull();
    expect(result.lossPattern).toBeNull();
    await expect(page.locator('#connectionPath')).toHaveText('TURN over TCP');
    await expect(page.locator('#connectionRibbon')).toContainText('TURN over TCP');
    await expect(page.locator('#measurementNotes')).toContainText('TCP retransmissions');
    await expect(page.locator('#packetLossValue')).toHaveText('Not measured');
});
