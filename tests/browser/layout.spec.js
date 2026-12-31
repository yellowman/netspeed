const { test, expect } = require('@playwright/test');

// Exercise classic scrollbars as well as the default overlay configuration in smoke.spec.js.
test.use({ launchOptions: {
    executablePath: process.env.NETSPEED_BROWSER || undefined,
    ignoreDefaultArgs: ['--hide-scrollbars']
} });

for (const [width, height] of [[1440, 900], [1280, 720], [768, 1024], [390, 844], [320, 640]]) {
    test(`Standard keeps the overview still across two runs at ${width}x${height}`, async ({ page }) => {
        await page.setViewportSize({ width, height });
        if (width === 1280) await page.addInitScript(() => localStorage.setItem('theme', 'light'));
        await page.goto('/');
        await page.waitForFunction(() => window.NetspeedApp.state.meta);
        const frames = await page.evaluate(async () => {
            await document.fonts.ready;
            const app = window.NetspeedApp;
            const frames = [];
            function measure(phase) {
                const boxes = {};
                const selectors = [
                    '.wordmark', '.app-nav nav a', '#themeToggle', '.dial', '#progressStatus', '#testTimestamp',
                    '.primary-metrics dt', '.metric-reading', '.metric-unit', '.endpoints > div',
                    '.app-footer button', '.app-footer a'
                ];
                for (const selector of selectors) {
                    boxes[selector] = Array.from(document.querySelectorAll(selector), element => {
                        const { x, y, width, height } = element.getBoundingClientRect();
                        return [x, y, width, height];
                    });
                }
                const target = document.querySelector(document.body.dataset.runState === 'running' ? '.dial-live' : '#startTestBtn');
                const { x, y, width, height } = target.getBoundingClientRect();
                boxes.center = [x, y, width, height];
                const plots = Array.from(document.querySelectorAll('.throughput-plot, .latency-box-plot, .delivery-summary'), node =>
                    node.getBoundingClientRect().toJSON());
                frames.push({ phase, boxes, plots, state: document.body.dataset.runState,
                    overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth });
            }

            let callbacks;
            app.SpeedTest.setCallbacks = handlers => { callbacks = handlers; };
            measure('ready');
            for (const packetLossPercent of [0.2, null]) {
                app.SpeedTest.start = async () => {
                    measure('starting');
                    callbacks.onMetaReceived({ ...app.state.meta, asOrganization: 'High Desert Fiber', asn: 64512 }, app.state.locations);
                    callbacks.onStageChange({ stage: 'download', outcome: 'running' });
                    callbacks.onProgress('download', 0);
                    const pause = document.querySelector('#pauseTestBtn');
                    pause.click();
                    measure('paused');
                    pause.click();
                    for (const speed of [4.2, 1005, 1250]) {
                        callbacks.onWindowProgress('download', speed, 1, 3);
                        measure('download ' + speed);
                    }
                    callbacks.onProgress('packet-loss', 0);
                    callbacks.onPacketLossProgress(1000, 1000, 998);
                    measure('waiting for acknowledgements');
                    callbacks.onComplete({}, {
                        downloadMbps: 1250, uploadMbps: 987.6, latencyUnloadedMs: 15, jitterMs: 1.2, packetLossPercent
                    }, {});
                };
                await app.startTest();
                measure('finished');
            }
            return frames;
        });
        for (const frame of frames) {
            expect(frame.overflow, frame.phase).toBe(false);
            expect(frame.boxes, frame.phase).toEqual(frames[0].boxes);
            if (frame.phase !== 'ready') expect(frame.plots, frame.phase).toEqual(frames[1].plots);
            if (frame.phase === 'finished') expect(frame.state).toBe('complete');
        }
        await expect(page.locator('#downloadResultsBtn')).toBeVisible();
        await expect(page.locator('#shareBtn')).toBeHidden();
        await expect(page.locator('#packetLossValue')).toHaveText('Not measured');
    });
}

for (const [width, height] of [[1440, 900], [900, 720], [390, 844], [320, 640]]) {
    test(`Observatory keeps the console steady at ${width}x${height}`, async ({ page }) => {
        await page.setViewportSize({ width, height });
        await page.goto('/alternate.html');
        await page.waitForFunction(() => window.NetspeedApp.state.meta);
        const frames = await page.evaluate(async () => {
            await document.fonts.ready;
            const app = window.NetspeedApp;
            const frames = [];
            function measure(phase) {
                const boxes = {};
                for (const selector of ['.app-nav', '.instrument-readout dt', '.metric-reading', '.action-bar', '.stage-rail', '.stage-select']) {
                    boxes[selector] = Array.from(document.querySelectorAll(selector), node => {
                        const { x, y, width, height } = node.getBoundingClientRect();
                        return [x, y, width, height];
                    });
                }
                boxes.chartTop = document.querySelector('.measurement-layout').getBoundingClientRect().top;
                frames.push({ phase, boxes, overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth });
            }
            let callbacks;
            app.SpeedTest.setCallbacks = handlers => { callbacks = handlers; };
            measure('ready');
            app.SpeedTest.start = async () => {
                measure('starting');
                callbacks.onStageChange({ stage: 'download', outcome: 'running' });
                callbacks.onProgress('download', 0);
                callbacks.onWindowProgress('download', 1250, 1, 3);
                measure('download');
                callbacks.onStageChange({ stage: 'download', outcome: 'succeeded' });
                callbacks.onProgress('packet-loss', 0);
                callbacks.onPacketLossProgress(1000, 1000, 998);
                measure('waiting for acknowledgements');
                callbacks.onComplete({}, {
                    downloadMbps: 1250, uploadMbps: 987.6, latencyUnloadedMs: 15, jitterMs: 1.2, packetLossPercent: 0.2
                }, {});
            };
            await app.startTest();
            measure('finished');
            return frames;
        });
        for (const frame of frames) {
            expect(frame.overflow, frame.phase).toBe(false);
            expect(frame.boxes, frame.phase).toEqual(frames[0].boxes);
        }
        await expect(page.locator('#downloadResultsBtn')).toBeVisible();
        await expect(page.locator('#shareBtn')).toBeVisible();
    });
}
