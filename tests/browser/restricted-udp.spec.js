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
