const { test, expect } = require('@playwright/test');
const { boundedMeasurement } = require('./measurement');

test('real browser loads the UI and verifies transfer receipts', async ({ page }) => {
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(String(error)));

    await page.goto('/');
    await expect(page).toHaveTitle('NetSpeed - Network Speed Test');
    const logo = page.getByRole('img', { name: 'NetSpeed', exact: true });
    await expect(logo).toHaveAttribute('src', 'img/logo.svg');
    expect(await logo.evaluate(image => image.naturalWidth)).toBeGreaterThan(0);
    await expect(page.locator('#startTestBtn')).toBeVisible();

    const meta = await page.evaluate(async () => window.NetspeedApp.SpeedTest.fetchMeta());
    expect(meta.measurementProtocolVersion).toBe(2);
    expect(meta.uploadReceiptVersion).toBe(1);
    expect(meta.maxTransferBytes).toBe(16 * 1024 * 1024);

    const downloaded = await page.evaluate(async () => {
        const response = await fetch('/__down?bytes=262144&measId=browser-e2e-download', {
            cache: 'no-store'
        });
        if (!response.ok || !response.body) {
            throw new Error(`download failed: ${response.status}`);
        }
        const reader = response.body.getReader();
        let total = 0;
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
        }
        return {
            total,
            cacheControl: response.headers.get('cache-control'),
            contentType: response.headers.get('content-type')
        };
    });
    expect(downloaded.total).toBe(262144);
    expect(downloaded.cacheControl).toBe('no-store, no-transform');
    expect(downloaded.contentType).toContain('application/octet-stream');

    const receipt = await page.evaluate(async () => {
        const payload = new Uint8Array(262144);
        payload.fill(0xa5);
        const response = await fetch('/__up?measId=browser-e2e-upload', {
            method: 'POST',
            headers: { 'Content-Type': 'application/octet-stream' },
            body: payload
        });
        if (!response.ok) {
            throw new Error(`upload failed: ${response.status}`);
        }
        return response.json();
    });
    expect(receipt.ok).toBe(true);
    expect(receipt.acceptedBytes).toBe(262144);
    expect(receipt.serverDurationNs).toBeGreaterThan(0);
    expect(pageErrors).toEqual([]);
});

for (const variant of [
    {
        path: '/alternate.html',
        title: 'NetSpeed Observatory - Progressive Network Analysis',
        bodyClass: 'alternate-ui'
    },
    {
        path: '/phosphor.html',
        title: 'NetSpeed Phosphor - Link Analyzer',
        bodyClass: 'phosphor-ui'
    }
]) {
    test(`${variant.bodyClass} browser interface loads the complete measurement surface`, async ({ page }) => {
        const pageErrors = [];
        page.on('pageerror', error => pageErrors.push(String(error)));

        await page.goto(variant.path);
        await expect(page).toHaveTitle(variant.title);
        await expect(page.locator('body')).toHaveClass(new RegExp(variant.bodyClass));
        await expect(page.locator('#startTestBtn')).toBeVisible();
        await expect(page.locator('.progress-rail [data-progress-stage]')).toHaveCount(7);
        await expect(page.locator('.measurement-ledger')).toBeVisible();
        await expect(page.locator('#packetsReceived')).toBeVisible();
        if (variant.bodyClass === 'alternate-ui') await expect(page.locator('#detailsWorkspace')).toHaveAttribute('open', '');
        else await expect(page.locator('#detailsWorkspace')).not.toHaveAttribute('open', '');
        expect(pageErrors).toEqual([]);
    });
}

test('Standard preserves transport-scoped reuse after WebSocket to HTTP fallback', async ({ page }) => {
    await page.route('https://unpkg.com/**', route => route.abort());
    await page.goto('/');
    const fallback = {
        httpTransport: { latency: { probeTransport: 'http', fallbackUsed: true, fallbackReason: 'echo timeout', verifiedReusedSamples: 1 } },
        latencySamples: [
            { condition: 'unloaded', rttMs: 12, probeTransport: 'websocket', connectionReused: true },
            { condition: 'unloaded', rttMs: 14, probeTransport: 'http', connectionReused: null, connectionSetupExcluded: true }
        ]
    };
    for (const width of [1440, 390, 320]) {
        await page.setViewportSize({ width, height: 1200 });
        await page.evaluate(value => window.NetspeedEvidence.setResults(value), fallback);
        await expect(page.locator('#measurementSignature')).toHaveText('WS reused -> HTTP (reuse unobserved) (fallback)');
        await expect(page.locator('#connectionRibbon')).toContainText('WebSocket RTT / reused -> HTTP RTT / reuse unobserved (fallback)');
        await expect(page.locator('#connectionRibbon')).not.toContainText('HTTP RTT / reused');
        expect(await page.evaluate(() => JSON.parse(document.querySelector('#rawEvidence').textContent))).toEqual(fallback);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }
    fallback.latencySamples[1].connectionReused = true;
    fallback.httpTransport.latency.verifiedReusedSamples = 0;
    await page.evaluate(value => window.NetspeedEvidence.setResults(value), fallback);
    await expect(page.locator('#measurementSignature')).toHaveText('WS reused -> HTTP reused (fallback)');
    await expect(page.locator('#connectionRibbon')).toContainText('HTTP RTT / reused');
});

test('Observatory uses a compact console and a selectable measurement inspector', async ({ page }) => {
    await page.route('https://unpkg.com/**', route => route.abort());
    await page.setViewportSize({ width: 1440, height: 1200 });
    await page.goto('/alternate.html');
    await expect(page.locator('.instrument-readout')).toBeVisible();
    await expect(page.locator('.primary-metrics')).toHaveCount(0);
    await expect(page.locator('#inspectorTitle')).toHaveText('Download / evidence');
    await page.evaluate(() => window.NetspeedEvidence.setResults({
        summary: { downloadMbps: 123.4, uploadMbps: 45.6 },
        throughputSamples: [
            { direction: 'download', sampleKind: 'window', sizeBytes: 1000000, durationMs: 1500, concurrency: 4, mbps: 123.4 },
            { direction: 'upload', sampleKind: 'window', sizeBytes: 500000, durationMs: 1500, concurrency: 2, mbps: 45.6 }
        ]
    }));
    await expect(page.locator('#acquisitionLedger tbody tr')).toHaveCount(2);
    const readout = await page.locator('.instrument-readout').boundingBox();
    const measurements = await page.locator('.measurement-content').boundingBox();
    const inspector = await page.locator('.evidence-inspector').boundingBox();
    expect(readout.height).toBeLessThanOrEqual(120);
    expect(inspector.x).toBeGreaterThanOrEqual(measurements.x + measurements.width);
    const upload = page.locator('.instrument-readout [data-direction="upload"]');
    await upload.click();
    await expect(upload).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('.instrument-readout [data-direction="download"]')).toHaveAttribute('aria-pressed', 'false');
    await expect(page.locator('#inspectorTitle')).toHaveText('Upload / evidence');
    await expect(page.locator('#inspectorContent')).toContainText('45.6');
    await page.locator('#inspectorDetailsBtn').click();
    await expect(page.locator('#panel-throughput')).toBeVisible();
    await expect(page.locator('#inspectorTitle')).toHaveText('Upload / evidence');
});

test('Observatory inspects actual chart samples with keyboard and pointer input', async ({ page }) => {
    await page.route('https://unpkg.com/**', route => route.abort());
    await page.setViewportSize({ width: 1440, height: 1200 });
    await page.goto('/alternate.html');
    await page.evaluate(() => {
        const samples = [
            { direction: 'download', sampleKind: 'window', sizeBytes: 1000000, durationMs: 1500, concurrency: 4, requestCount: 12, mbps: 5.3 },
            { direction: 'download', sampleKind: 'window', sizeBytes: 2000000, durationMs: 1500, concurrency: 4, requestCount: 24, mbps: 10.7 }
        ];
        window.NetspeedEvidence.setResults({ throughputSamples: samples });
        window.NetspeedApp.Charts.sparkline(document.querySelector('#downloadSparkline'), samples.map(s => s.mbps), { width: 340, height: 124, showAxes: true, samples, direction: 'download' });
    });
    const chart = page.locator('#downloadSparkline svg');
    await chart.focus();
    await page.keyboard.press('Home');
    await expect(chart).toHaveAttribute('data-selected-sample', '0');
    await expect(page.locator('#downloadMeasurementStrip')).toContainText('window 1/2, 5.3 Mbps, 1.0 MB, 4 flows, 12 req, 1500 ms');
    await expect(page.locator('#inspectorContent')).toContainText('Selected window');
    await expect(page.locator('[data-measurement="throughput"][data-direction="download"]')).toHaveClass(/is-inspected/);
    await page.keyboard.press('End');
    await expect(chart).toHaveAttribute('data-selected-sample', '1');
    await expect(page.locator('#downloadMeasurementStrip')).toContainText('24 req');
    const bounds = await chart.boundingBox();
    await page.mouse.move(bounds.x + 2, bounds.y + bounds.height / 2);
    await expect(chart).toHaveAttribute('data-selected-sample', '0');
});

test('failed WebSocket upgrade keeps both loaded directions on warm HTTP', async ({ page }) => {
    test.setTimeout(90_000);
    const session = await boundedMeasurement(page, '/phosphor.html', { rejectUpgrade: true });
    const upgrades = [];
    session.on('Network.webSocketCreated', ({ url }) => upgrades.push(new URL(url).pathname));
    const result = await page.evaluate(async () => {
        await window.NetspeedApp.startTest();
        return window.NetspeedApp.state.evidence;
    });
    expect(upgrades).toEqual(['/__ws-disabled']);
    expect(result.error).toBeFalsy();
    expect(result.stageOutcomes.complete.outcome).toBe('succeeded');
    expect(result.httpTransport.latency).toMatchObject({ fallbackUsed: true, activeTransport: 'http' });
    for (const direction of ['download', 'upload']) {
        const windows = result.throughputSamples.filter(s => s.direction === direction && s.sampleKind === 'window');
        expect(windows).toHaveLength(3);
        const probes = result.latencySamples.filter(s => s.condition === direction);
        expect(probes.length).toBeGreaterThanOrEqual(3);
        for (const probe of probes) {
            expect(probe).toMatchObject({ probeTransport: 'http', loadOverlapped: true, connectionSetupExcluded: true });
            expect(probe.rttMs).toBeGreaterThan(0);
            const { before, after } = probe.loadOverlapEvidence;
            expect(before.active).toBeGreaterThan(0);
            expect(after.active).toBeGreaterThan(0);
            expect(before.gapGeneration).toBe(after.gapGeneration);
        }
    }
});

test('progress rail preserves unavailable packet-path outcome after completion', async ({ page }) => {
    test.setTimeout(90_000);
    await boundedMeasurement(page, '/alternate.html');
    await page.evaluate(() => {
        window.NetspeedApp.SpeedTest.CONFIG.latencyProbes = 3;
        window.NetspeedApp.SpeedTest.CONFIG.packetLossPackets = 3;
        window.NetspeedApp.SpeedTest.CONFIG.packetLossInterval = 0;
        window.NetspeedApp.SpeedTest.CONFIG.packetLossExtraWait = 0;
    });

    await page.locator('#startTestBtn').click();
    await expect(page.locator('#progressStatus')).toHaveText('Test complete', { timeout: 75_000 });

    const packetStage = page.locator('[data-progress-stage="packet-loss"]');
    await expect(packetStage).toHaveAttribute('data-outcome', 'unavailable');
    await expect(packetStage).toHaveClass(/is-unavailable/);
    await expect(packetStage).not.toHaveClass(/is-complete/);
    await expect(page.locator('[data-progress-stage="complete"]')).toHaveAttribute('data-outcome', 'succeeded');
    await expect(page.locator('#packetLossValue')).toHaveText('Not measured');
    await expect(page.locator('#packetLossDetail')).toContainText('Unable to perform measurement');
    await expect(page.locator('#measurementNotes')).toBeVisible();

    const outcomes = await page.evaluate(() => window.NetspeedApp.state.stageOutcomes);
    expect(outcomes['packet-loss'].outcome).toBe('unavailable');
    expect(outcomes.complete.outcome).toBe('succeeded');
    const raw = await page.evaluate(() => JSON.parse(document.querySelector('#rawEvidence').textContent));
    const uploads = raw.throughputSamples.filter(s => s.direction === 'upload' && s.sampleKind === 'window');
    expect(uploads).toHaveLength(3);
    for (const window of uploads) {
        const receipts = window.transfers.map(t => t.receipt);
        expect(receipts.reduce((n, r) => n + r.acceptedBytes, 0)).toBe(window.sizeBytes);
        expect(Math.max(...receipts.map(r => r.windowReadBytes))).toBe(window.sizeBytes);
        for (const { clientTiming, receipt } of window.transfers) {
            expect(clientTiming.windowOffsetMs).toBeGreaterThanOrEqual(0);
            expect(clientTiming.durationMs).toBeGreaterThan(0);
            expect(clientTiming.xhrBodySentMs).toBeLessThanOrEqual(clientTiming.durationMs);
            expect(receipt.receiver.reads).toBeGreaterThan(0);
            expect(receipt.receiver.lastByteUs).toBeLessThanOrEqual(receipt.serverDurationNs / 1000);
            expect(receipt.receiver.maxGapUs).toBeGreaterThanOrEqual(receipt.receiver.gapInReadUs);
            if (process.platform === 'linux') {
                expect(receipt.receiver.tcp.available).toBe(true);
                expect(receipt.receiver.tcp.delta.outOfOrderPackets).toBeGreaterThanOrEqual(0);
            }
        }
    }
    expect(raw.measurementEvents.some(event => event.type === 'window')).toBe(true);
    expect(raw.measurementEvents.some(event => event.type === 'latency')).toBe(true);
    expect(raw.measurementEvents.every(event => event.source === 'client-progress-callback' && Number.isFinite(event.observedAt))).toBe(true);
    await expect(page.locator('#recentEvents .event-line')).toHaveCount(4);
});

test('progress rail preserves a failed transfer stage instead of completing the sequence', async ({ page }) => {
    test.setTimeout(60_000);

    await page.route(/\/__down(?:\?|$)/, async route => {
        const url = new URL(route.request().url());
        if (url.searchParams.get('bytes') === '0') {
            await route.continue();
            return;
        }
        await route.fulfill({
            status: 503,
            contentType: 'text/plain',
            body: 'deliberate download failure'
        });
    });

    await page.goto('/alternate.html');
    await page.evaluate(() => {
        window.NetspeedApp.SpeedTest.CONFIG.latencyProbes = 3;
    });

    await page.locator('#startTestBtn').click();
    await expect(page.locator('#progressStatus')).toHaveText('Test failed', { timeout: 45_000 });

    await expect(page.locator('[data-progress-stage="download"]')).toHaveAttribute('data-outcome', 'failed');
    await expect(page.locator('[data-progress-stage="download"]')).toHaveClass(/is-failed/);
    await expect(page.locator('[data-progress-stage="packet-loss"]')).toHaveAttribute('data-outcome', 'pending');
    await expect(page.locator('[data-progress-stage="packet-loss"]')).not.toHaveClass(/is-complete/);
    await expect(page.locator('[data-progress-stage="complete"]')).toHaveAttribute('data-outcome', 'failed');
});

test('shared-result state survives switching among all presentation variants', async ({ page }) => {
    await page.route('https://unpkg.com/**', route => route.abort());
    await page.addInitScript(() => {
        Object.defineProperty(navigator, 'share', {
            configurable: true,
            value: async data => { window.__netspeedSharedURL = data.url; }
        });
    });

    await page.goto('/index.html');
    await page.waitForFunction(() => Boolean(window.NetspeedApp.state.meta));
    await page.evaluate(() => {
        const state = window.NetspeedApp.state;
        state.summary = {
            downloadMbps: 123.4,
            uploadMbps: 45.6,
            latencyUnloadedMs: 12.3,
            jitterMs: 1.2,
            packetLossPercent: 0.2
        };
        state.quality = {
            videoStreaming: 'Great',
            gaming: 'Great',
            videoChatting: 'Great'
        };
        state.packetLoss = {
            lossPercent: 0.2,
            sent: 1000,
            received: 998,
            rttStatsMs: { min: 10, median: 12, p90: 15 },
            jitterMs: 3
        };
        state.downloadSamples = [120, 123.4, 126].map(mbps => ({ mbps }));
        state.uploadSamples = [44, 45.6, 47].map(mbps => ({ mbps }));
        state.latencySamples = [
            { condition: 'unloaded', rttMs: 11 },
            { condition: 'unloaded', rttMs: 12 },
            { condition: 'unloaded', rttMs: 13 },
            { condition: 'download', rttMs: 20 },
            { condition: 'download', rttMs: 21 },
            { condition: 'upload', rttMs: 22 },
            { condition: 'upload', rttMs: 23 }
        ];
        state.meta = { colo: 'RDM', latitude: 44.05, longitude: -121.31 };
        state.locations = [{ iata: 'RDM', city: 'Redmond', cca2: 'US', lat: 44.27, lon: -121.17 }];
        document.getElementById('shareBtn').disabled = false;
    });
    await page.locator('#shareBtn').click();
    const sharedURL = await page.evaluate(() => window.__netspeedSharedURL);
    expect(sharedURL).toBeTruthy();
    const shared = new URL(sharedURL);
    expect(shared.searchParams.get('r')).toBeTruthy();

    shared.pathname = '/alternate.html';
    await page.goto(shared.href);
    await expect(page.locator('#downloadSpeed')).toHaveText('123.4');
    const encoded = new URL(page.url()).searchParams.get('r');

    const targetPaths = {
        phosphor: '/phosphor.html',
        standard: '/', // net/http's FileServer canonicalizes index.html to ./.
        alternate: '/alternate.html'
    };
    for (const target of ['phosphor', 'standard', 'alternate']) {
        await Promise.all([
            page.waitForURL(url => url.pathname === targetPaths[target] && url.searchParams.get('r') === encoded),
            page.locator(`[data-interface-link="${target}"]`).first().click()
        ]);
        expect(new URL(page.url()).searchParams.get('r')).toBe(encoded);
        await expect(page.locator('#downloadSpeed')).toHaveText('123.4');
    }
});

for (const path of ['/index.html', '/alternate.html', '/phosphor.html']) {
    test(`${path} keeps live speeds separate from raw calibration and window samples`, async ({ page }) => {
        await page.route('https://unpkg.com/**', route => route.abort());
        await page.goto(path);
        const readings = await page.evaluate(async () => {
            const app = window.NetspeedApp;
            const seen = [];
            let callbacks;
            app.SpeedTest.setCallbacks = handlers => { callbacks = handlers; };
            app.SpeedTest.start = async () => {
                for (const direction of ['download', 'upload']) {
                    const record = () => seen.push([
                        document.getElementById(direction + 'Speed').textContent,
                        document.getElementById(direction + 'Unit').textContent
                    ]);
                    const transfer = direction === 'download' ? callbacks.onDownloadProgress : callbacks.onUploadProgress;
                    callbacks.onProgress(direction, 0);
                    transfer('100kB', 1, 3, { direction, sampleKind: 'baseline', durationMs: 1, mbps: 800 }, 1, 6, 3);
                    callbacks.onWindowProgress(direction, null, 0.5, 3);
                    record();
                    callbacks.onWindowProgress(direction, 995, 1, 3);
                    transfer('window-1', 1, 1, { direction, sampleKind: 'window', durationMs: 1550, mbps: 1025 }, 1, 3);
                    record();
                    callbacks.onWindowProgress(direction, 1005, 1.1, 3);
                    record();
                    callbacks.onWindowProgress(direction, 1070, 1.2, 3);
                    callbacks.onWindowProgress(direction, 990, 1.3, 3);
                    record();
                    callbacks.onWindowProgress(direction, 990, 3, 3);
                    record();
                }
            };
            await app.startTest();
            return seen;
        });
        const expected = [['-', 'Mbps'], ['995.0', 'Mbps'], ['1005.0', 'Mbps'], ['0.99', 'Gbps'], ['990.0', 'Mbps']];
        expect(readings).toEqual([...expected, ...expected]);
    });

    test(`${path} reports short echoes beside the affected RTT and keeps TURN as the packet path`, async ({ page }) => {
        await page.route('https://unpkg.com/**', route => route.abort());
        await page.goto(path);
        await page.evaluate(async () => {
            const app = window.NetspeedApp;
            let finish;
            app.SpeedTest.setCallbacks = callbacks => { finish = callbacks.onComplete; };
            app.SpeedTest.start = async () => finish({
                latencySamples: Array.from({ length: 20 }, (_, i) => ({
                    condition: 'unloaded', probeTransport: 'websocket', connectionReused: true,
                    timingResolutionLimited: i < 2, rawRttMs: i < 2 ? 0 : 1, rttMs: i < 2 ? null : 1
                })),
                dataChannelStats: { connectionType: 'relay' },
                idleEchoTrain: { count: 17, durationMs: 8, meanMs: 8 / 17 },
                testConfidence: {
                    overall: 'high', overallScore: 90,
                    warnings: ['Browser timer resolution limited some latency samples'],
                    metrics: {
                        sampleCount: { adequate: true, unloadedLatency: 18 },
                        timingAccuracy: { accurate: false, fallbackTiming: false, resolutionLimitedSamples: 2 }
                    }
                }
            }, { latencyUnloadedMs: 1, jitterMs: 0, downloadMbps: 100, uploadMbps: 50 }, {});
            await app.startTest();
        });
        await expect(page.locator('#progressStatus')).toHaveText('Test complete');
        await expect(page.locator('#measurementNotes')).toBeHidden();
        await expect(page.locator('#connectionPath')).toHaveText('TURN relay');
        await expect(page.locator('#unloadedLatencyEvidenceLine')).toContainText('18/20 accepted');
        await expect(page.locator('#unloadedLatencyEvidenceLine')).toContainText('0.47 ms serial mean (17 echoes)');
        await expect(page.locator('#unloadedLatencyEvidenceLine')).not.toContainText('below timer resolution');
        await expect(page.locator('#uploadLatencyEvidenceLine')).not.toContainText('below timer resolution');
        await expect(page.locator('#unloadedLatencyEvidence')).toContainText('Excluded from RTT and jitter statistics');
        await expect(page.locator('#timingDetail')).toHaveText('2 RTT samples below timer resolution');
        const raw = JSON.parse(await page.locator('#rawEvidence').textContent());
        expect(raw.latencySamples.filter(sample => sample.rttMs === null)).toHaveLength(2);
        expect(raw.testConfidence.overallScore).toBe(90);
    });

    test(`${path} evidence is lossless, keyboard accessible, and responsive`, async ({ page }) => {
        await page.route('https://unpkg.com/**', route => route.abort());
        await page.goto(path);
        await page.waitForFunction(() => Boolean(window.NetspeedApp && window.NetspeedEvidence));
        await page.evaluate(async () => {
            await document.fonts.ready;
            window.NetspeedEvidence.setResults({
                meta: { measurementProtocolVersion: 2 },
                latencySamples: [{ condition: 'unloaded', rawRttMs: 0, rttMs: null, timingResolutionLimited: true }],
                packetLoss: { unavailable: true, reason: 'TURN relay unavailable' },
                testConfidence: { warnings: ['Loaded-latency overlap was incomplete'] },
                futureTelemetry: { zero: 0, disabled: false, missing: null, text: '<img src=x onerror=alert(1)>' }
            });
        });
        const notes = page.locator('#measurementNotes');
        await expect(notes).not.toContainText('Browser timer resolution');
        await expect(notes).toContainText('Loaded-latency overlap was incomplete');
        await expect(notes).toContainText('TURN relay unavailable');
        await expect(notes.getByRole('listitem')).toHaveCount(2);
        const terminal = path === '/phosphor.html';
        await expect(notes.getByRole('heading')).toHaveText(terminal ? 'NOTES 2' : '2 measurement notes');
        if (path === '/alternate.html') await expect(page.locator('.measurement-layout + #measurementNotes')).toBeVisible();
        for (const [label, section] of [[terminal ? 'RTT' : 'Latency', 'latency'], [terminal ? 'LOSS' : 'Packet loss', 'packet']]) {
            const button = notes.getByRole('button', { name: `View ${label} details` });
            await button.press('Enter');
            await expect(page.locator(`#panel-${section}`)).toBeVisible();
            await expect(page.locator(`#tab-${section}`)).toBeFocused();
        }
        await page.getByRole('button', { name: 'View details', exact: true }).click();
        await page.locator('#tab-latency').click();
        await page.keyboard.press('ArrowRight');
        await expect(page.locator('#tab-packet')).toBeFocused();
        await expect(page.locator('#panel-packet')).toBeVisible();
        await page.keyboard.press('End');
        await expect(page.locator('#tab-raw')).toBeFocused();
        await expect(page.locator('#rawEvidence img')).toHaveCount(0);
        const raw = await page.locator('#rawEvidence').textContent();
        expect(await page.locator('body').innerText()).not.toMatch(/[^\x00-\x7f]/);
        expect(JSON.parse(raw).futureTelemetry).toEqual({ zero: 0, disabled: false, missing: null, text: '<img src=x onerror=alert(1)>' });

        for (const width of [1440, 768, 390, 320]) {
            await page.setViewportSize({ width, height: 1200 });
            for (const theme of ['light', 'dark']) {
                await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
                expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
                expect(await notes.evaluate(node => node.scrollWidth <= node.clientWidth && node.scrollHeight <= node.clientHeight)).toBe(true);
            }
            if (terminal) {
                for (const columns of ['132', '40', '80']) {
                    await page.locator('#terminalColumns').selectOption(columns);
                    await expect(page.locator('body')).toHaveAttribute('data-columns', columns);
                    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
                    expect(await notes.locator('li').evaluateAll(rows => rows.every(row =>
                        row.offsetHeight % 20 === 0 && row.scrollWidth <= row.clientWidth &&
                        row.lastElementChild.offsetLeft - row.firstElementChild.offsetLeft === 90
                    ))).toBe(true);
                }
            }
        }
        if (path === '/phosphor.html') {
            await page.keyboard.press('F2');
            await expect(page.locator('#panel-throughput')).toBeVisible();
            await page.keyboard.press('Escape');
            await expect(page.locator('#detailsWorkspace')).not.toHaveAttribute('open', '');
        }
        await page.evaluate(() => window.NetspeedEvidence.setResults(null));
        await expect(notes).toBeHidden();
        await expect(notes.locator('li')).toHaveCount(0);
    });
}

test('Phosphor fits an unavailable reading and long failure reason in 40 columns', async ({ page }) => {
    await page.goto('/phosphor.html');
    await page.locator('#terminalColumns').selectOption('40');
    const reason = 'TURN unavailable \u2014 ' + 'relay-name'.repeat(6);
    await page.evaluate(async reason => {
        await document.fonts.ready;
        const app = window.NetspeedApp;
        let finish;
        app.SpeedTest.setCallbacks = callbacks => { finish = callbacks.onComplete; };
        app.SpeedTest.start = async () => finish({ packetLoss: { unavailable: true, reason } },
            { downloadMbps: 800, uploadMbps: 200, latencyUnloadedMs: 1, jitterMs: 0 }, {});
        await app.startTest();
    }, reason);
    await expect(page.locator('#packetLossValue')).toHaveText('-');
    await expect(page.locator('#packetLossValue .na-marker')).toHaveAttribute('aria-label', 'Not measured');
    await expect(page.locator('.terminal-metrics tbody tr').first()).toHaveCSS('height', '20px');
    const notes = page.locator('#measurementNotes');
    await expect(notes.getByRole('heading')).toHaveText('NOTES 1');
    await expect(notes).toContainText(reason.replace('\u2014', '-'));
    expect(await notes.evaluate(n => n.scrollWidth <= n.clientWidth)).toBe(true);
    expect(JSON.parse(await page.locator('#rawEvidence').textContent()).packetLoss.reason).toBe(reason);
});

for (const blockDirect of [false, true]) {
    test(`Standard measures packet delivery through ${blockDirect ? 'TURN fallback' : 'direct UDP when host candidates are available'}`, async ({ page }) => {
        test.skip(process.env.NETSPEED_E2E_TURN !== '1', 'Requires embedded TURN');
        test.setTimeout(90000);
        const errors = [];
        page.on('pageerror', error => errors.push(error.message));
        let credentials = 0;
        page.on('request', request => {
            if (request.url().endsWith('/api/turn/credentials')) credentials++;
        });
        if (blockDirect) {
            // Simulate a browser refusing the direct peer. TURN, the selected
            // candidate pair, data channel and peer counters are real.
            await page.addInitScript(() => {
                const Peer = window.RTCPeerConnection;
                window.RTCPeerConnection = class extends Peer {
                    constructor(config) {
                        if (config.iceTransportPolicy !== 'relay') throw new Error('Direct path blocked');
                        super(config);
                    }
                };
            });
        }
        await boundedMeasurement(page, '/', { packets: true });
        await page.evaluate(() => {
            Object.assign(window.NetspeedApp.SpeedTest.CONFIG, {
                latencyProbes: 5,
                packetLossPackets: 30, packetLossExtraWait: 500
            });
        });
        await page.locator('#startTestBtn').click();
        await expect(page.locator('#progressStatus')).toHaveText('Test complete', { timeout: 75000 });
        const result = JSON.parse(await page.locator('#rawEvidence').textContent());
        expect(result.stageOutcomes['packet-loss']).toMatchObject({ outcome: 'succeeded' });
        const { sendDurationMs, maxSendGapMs, windowWaits, bufferWaits } = result.packetLoss.pacing;
        expect(maxSendGapMs).toBeGreaterThan(0);
        expect(sendDurationMs).toBeGreaterThanOrEqual(maxSendGapMs);
        expect(bufferWaits).toBe(0);
        expect(windowWaits).toBe(0); // 30 probes cannot build up 320 ms of lead.
        // Some CI network namespaces expose no host candidates to Chromium.
        // A usable host offer must always win and never request credentials.
        const relay = blockDirect || result.packetLoss.ice.direct.candidates === 0;
        expect(credentials).toBe(relay ? 1 : 0);
        expect(result.packetLoss.path).toBe(relay ? 'turn-udp' : 'direct-udp');
        expect(result.dataChannelStats.protocol).toBe('udp');
        if (relay) {
            expect(result.dataChannelStats.localCandidateType).toBe('relay');
            expect(result.packetLoss.ice.relayCandidates).toBeGreaterThan(0);
            expect(result.packetLoss.ice.transports).toEqual(['udp']);
            expect(result.packetLoss.fallbackReason).toBe(blockDirect ? 'Direct path blocked' : 'No direct UDP candidate');
        } else {
            expect(result.dataChannelStats.localCandidateType).not.toBe('relay');
            expect(result.packetLoss.ice.direct.candidates).toBeGreaterThan(0);
        }
        expect(result.packetLoss.frameSizeBytes).toBe(1200);
        expect(result.packetLoss.sent).toBe(30);
        expect(result.packetLoss.received).toBeGreaterThan(0);
        expect(result.packetLoss.received).toBeLessThanOrEqual(result.packetLoss.acknowledgementsSent);
        expect(result.packetLoss.acknowledgementsSent).toBeLessThanOrEqual(result.packetLoss.forwardReceived);
        await expect(page.locator('#connectionPath')).toHaveText(relay ? 'TURN relay' : 'Direct UDP');
        await expect(page.locator('#connectionRibbon')).toContainText(relay ? 'TURN relay' : 'Direct UDP');
        await expect(page.locator('#measurementNotes')).not.toContainText('TURN relay');
        expect(errors).toEqual([]);
    });
}

test('Standard starts with one test control and keeps details accessible', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('#startTestBtn')).toBeEnabled();
    await expect(page.locator('#pauseTestBtn')).toBeHidden();
    await expect(page.locator('#shareBtn')).toBeHidden();
    await expect(page.locator('.measurement-layout')).toBeHidden();
    for (const width of [1440, 768, 390, 320]) {
        await page.setViewportSize({ width, height: 800 });
        await expect(page.locator('#startTestBtn')).toBeInViewport();
        await expect(page.locator('.primary-metrics .metric')).toHaveCount(5);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }
    await page.locator('#themeToggle').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await page.getByRole('button', { name: 'How it works' }).click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('#aboutTest')).toBeFocused();
    await page.getByRole('button', { name: 'View details' }).click();
    await expect(page.locator('#panel-overview')).toBeVisible();
});

test('Phosphor keeps the README typeface and character cells from ready through inspection', async ({ page }) => {
    await page.goto('/phosphor.html');
    await page.evaluate(() => document.fonts.ready);
    expect(await page.evaluate(() => [...document.fonts].some(face =>
        face.family === 'GlassTTYVT220' && face.status === 'loaded'))).toBe(true);
    await expect(page.locator('body')).toHaveAttribute('data-columns', '132');
    for (const selector of ['.empty-figure', '#terminalColumns', '#detailsWorkspace summary', '.evidence-table dd', '#rawEvidence']) {
        const cell = page.locator(selector).first();
        await expect(cell).toHaveCSS('font-size', '20px');
        await expect(cell).toHaveCSS('line-height', '20px');
        await expect(cell).toHaveCSS('font-family', /GlassTTYVT220/);
    }
    await page.evaluate(() => {
        window.NetspeedApp.Charts.sparkline(document.querySelector('#downloadSparkline'), [5, 10, 8]);
        window.NetspeedApp.Charts.boxPlot(document.querySelector('#unloadedLatencyBoxPlot'), [5, 10, 8]);
    });
    for (const width of ['132', '40', '80']) {
        await page.locator('#terminalColumns').selectOption(width);
        await expect.poll(() => page.evaluate(() => [...document.querySelectorAll('.terminal-plot')].every(plot =>
            plot.textContent.length && plot.scrollWidth <= plot.clientWidth))).toBe(true);
    }
    await page.locator('#terminalColumns').selectOption('40');
    await page.reload();
    await expect(page.locator('body')).toHaveAttribute('data-columns', '40');
    await expect(page.locator('svg, canvas, .leaflet-container')).toHaveCount(0);
});

// Compare actual SVG screen coordinates across frames. Animation names alone
// don't tell us whether the rendering engine is advancing the transforms.
async function checkMotion(page, spinning) {
    const movement = await page.evaluate(async () => {
        const layers = ['.dial-sweep', '.dial-ticks', '.ribbon:first-of-type', '.ribbon:last-of-type'];
        const sample = () => layers.map(selector => document.querySelector(selector + ' svg').getScreenCTM());
        const before = sample();
        await new Promise(resolve => setTimeout(resolve, 260));
        return sample().map((matrix, i) => {
            const delta = before[i].inverse().multiply(matrix);
            return { rotation: Math.atan2(delta.b, delta.a), travel: Math.hypot(delta.e, delta.f) };
        });
    });
    const [sweep, ticks, first, second] = movement;
    if (spinning) {
        expect(sweep.rotation).toBeGreaterThan(0);
        expect(ticks.rotation).toBeLessThan(0);
    } else {
        expect(sweep.rotation).toBeCloseTo(0, 5);
        expect(ticks.rotation).toBeCloseTo(0, 5);
    }
    expect(first.travel).toBeGreaterThan(0);
    expect(second.travel).toBeGreaterThan(0);
}

test('Standard spins in opposite directions, then keeps just the waves moving', async ({ page }) => {
    test.setTimeout(90_000);
    await page.addInitScript(() => localStorage.setItem('netspeed.motion', 'off'));
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await boundedMeasurement(page, '/');
    expect(await page.evaluate(() => window.crossOriginIsolated)).toBe(true);
    const sweep = page.locator('.dial-sweep');
    const ticks = page.locator('.dial-ticks');
    const waves = page.locator('.signal .ribbon');
    await expect(sweep).toHaveCSS('animation-name', 'none');
    await expect(waves.first()).toHaveCSS('animation-name', 'none');
    const overview = () => page.locator('.dial, #progressStatus, .primary-metrics, .endpoints, .app-footer')
        .evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().toJSON()));
    const ready = await overview();
    await page.locator('#startTestBtn').click();
    await expect(sweep).toHaveCSS('animation-name', 'dial-spin');
    await expect(sweep).toHaveCSS('animation-direction', 'normal');
    await expect(ticks).toHaveCSS('animation-direction', 'reverse');
    await expect(waves).toHaveCount(2);
    await expect(waves.first()).toHaveCSS('animation-name', 'wave-drift');
    await expect(waves.last()).toHaveCSS('animation-name', 'wave-drift');
    await expect(page.locator('.dial-live')).toHaveCSS('transform', 'none');
    expect(await overview()).toEqual(ready);
    await checkMotion(page, true);
    await expect(page.getByRole('button', { name: 'Motion' })).toHaveCount(0);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await checkMotion(page, true);
    await expect(page.locator('#progressStatus')).toHaveText('Test complete', { timeout: 75_000 });
    await expect(sweep).toBeVisible();
    await expect(ticks).toBeVisible();
    await expect(sweep).toHaveCSS('animation-play-state', 'paused');
    await expect(ticks).toHaveCSS('animation-play-state', 'paused');
    await expect(waves.first()).toHaveCSS('animation-name', 'wave-drift');
    expect(await overview()).toEqual(ready);
    await checkMotion(page, false);
    await expect(page.locator('#startTestBtn')).toHaveText('Run again');
    for (const width of [1440, 390, 320]) {
        await page.setViewportSize({ width, height: 800 });
        await expect(page.locator('#startTestBtn')).toBeInViewport();
        await expect(page.locator('#downloadResultsBtn')).toBeVisible();
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }
});

test('missing the third upload echo fails overlap but preserves independent UDP evidence', async ({ page }) => {
    test.skip(process.env.NETSPEED_E2E_TURN !== '1', 'Requires embedded TURN');
    test.setTimeout(90000);
    await boundedMeasurement(page, '/', { packets: true });
    await page.evaluate(() => {
        const app = window.NetspeedApp;
        Object.assign(app.SpeedTest.CONFIG, { packetLossPackets: 30, packetLossExtraWait: 500 });
        // Deliver the third actual echo after its load interval has drained.
        const descriptor = Object.getOwnPropertyDescriptor(WebSocket.prototype, 'onmessage');
        Object.defineProperty(WebSocket.prototype, 'onmessage', {
            ...descriptor,
            set(handler) {
                if (!handler) return descriptor.set.call(this, handler);
                descriptor.set.call(this, event => {
                    const uploads = app.state.measurementEvents.filter(e => e.type === 'latency' && e.condition === 'upload');
                    if (uploads.length === 2) setTimeout(() => handler.call(this, event), 2400);
                    else handler.call(this, event);
                });
            }
        });
    });
    await page.locator('#startTestBtn').click();
    await expect(page.locator('#progressStatus')).toHaveText('Test failed', { timeout: 75000 });
    const result = JSON.parse(await page.locator('#rawEvidence').textContent());
    expect(result.error.message).toContain('2/5 continuously-overlapped probes');
    expect(result.stageOutcomes.upload.outcome).toBe('failed');
    expect(result.throughputSamples.some(s => s.direction === 'upload' && s.windowIndex === 1)).toBe(false);
    expect(result.stageOutcomes['loaded-latency']).toMatchObject({ outcome: 'failed', counts: { upload: 2 } });
    expect(result.latencySamples.filter(s => s.condition === 'upload')).toHaveLength(2);
    expect(result.discardedLatencySamples.some(s => s.discardReason === 'no-continuous-load-overlap')).toBe(true);
    expect(result.stageOutcomes.complete.outcome).toBe('failed');
    expect(result.summary).toBeUndefined();
    expect(result.stageOutcomes['packet-loss'].outcome).toBe('succeeded');
    expect(result.packetLoss.received).toBeGreaterThan(0);
    expect(result.packetLoss.ice.tcpFallback).toBeUndefined();
    expect(result.packetLoss.path).toBe(result.packetLoss.ice.direct.candidates ? 'direct-udp' : 'turn-udp');
    expect(result.dataChannelStats.protocol).toBe('udp');
});
