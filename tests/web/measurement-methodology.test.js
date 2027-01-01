'use strict';

const assert = require('node:assert/strict');
global.window = global.window || { location: { origin: 'http://test.local' } };
const SpeedTest = require('../../web/js/speedtest.js');
const hooks = SpeedTest.__test;

function closeEnough(got, want, epsilon = 1e-9) {
    assert.ok(Math.abs(got - want) < epsilon, `${got} is not within ${epsilon} of ${want}`);
}

async function testExactPacketFrames() {
    const probe = hooks.encodePacketFrame(42, 1_700_000_000_123, false, 0);
    assert.equal(probe.byteLength, 1200);
    assert.deepEqual(hooks.decodePacketFrame(probe), {
        acknowledgement: false,
        sequence: 42,
        sentAtUnixMilli: 1_700_000_000_123,
        recvAtUnixMilli: 0
    });

    const acknowledgement = hooks.encodePacketFrame(42, 1_700_000_000_123, true, 1_700_000_000_125);
    assert.equal(acknowledgement.byteLength, 1200);
    assert.deepEqual(hooks.decodePacketFrame(acknowledgement), {
        acknowledgement: true,
        sequence: 42,
        sentAtUnixMilli: 1_700_000_000_123,
        recvAtUnixMilli: 1_700_000_000_125
    });

    // Verify the padding independently for every rotation and a large
    // sequence. A pair of inverse encoder/decoder bugs must not pass.
    for (const seq of [...Array(256).keys(), 0xffffffff]) {
        const bytes = hooks.encodePacketFrame(seq, 0);
        for (let i = 32; i < 1200; i++) assert.equal(bytes[i], (seq + 31 * i) & 255);
        assert.equal(hooks.decodePacketFrame(bytes).sequence, seq);
    }
    for (const index of [32, 33, 34, 35, 1198]) {
        const damaged = acknowledgement.slice();
        damaged[index] ^= 1;
        assert.throws(() => hooks.decodePacketFrame(damaged), new RegExp('byte ' + index + '$'));
    }
    const corrupt = acknowledgement.slice();
    corrupt[1199] ^= 0xff;
    assert.throws(() => hooks.decodePacketFrame(corrupt), /Corrupt packet-loss padding/);
    assert.throws(() => hooks.decodePacketFrame(corrupt.subarray(0, 1199)), /frame size 1199/);
}

async function testSharedStatistics() {
    closeEnough(hooks.percentile([1, 2, 3, 4, 100], 90), 61.6);
    assert.deepEqual(
        hooks.prepareLatency([100, 80, 10, 11, 12, 13, 14, 2000], 2),
        [10, 11, 12, 13, 14]
    );
    closeEnough(hooks.calculateJitter([10, 20, 30]), 8);
    closeEnough(hooks.coefficientOfVariation([10, 20, 30]), 40.8248290463863);
}

async function testBoundedWindowPlans() {
    hooks.setServerCapabilities(1 << 30, 1, 2, 1);
    hooks.resetRequestStreamingSupport();
    const download = hooks.selectWindowPlan(1_000_000, 1 << 30, 'download');
    assert.equal(download.chunkBytes, 256 * 1024 * 1024);
    assert.equal(download.concurrency, 5);
    assert.equal(download.windows, 3);
    assert.equal(download.loadedWindow, 1);

    // At 8 Mbps a nominal 250 ms GET only carries 250,000 bytes.
    // Five 100 ms echoes and four 25 ms gaps need 600,000 bytes.
    const plan = (rtt, direction = 'download', quick = false, max = 1 << 30) =>
        hooks.selectWindowPlan(8, max, direction, quick, rtt);
    assert.deepEqual(plan(30), plan(0));
    assert.deepEqual(plan(NaN), plan(0));
    assert.equal(plan(0).chunkBytes, 4 * 65536);
    assert.deepEqual(plan(100), { ...plan(0), chunkBytes: 10 * 65536 });
    assert.equal(plan(900).chunkBytes, 12 * 65536);
    assert.equal(plan(900, 'download', true).chunkBytes, 8 * 65536);
    assert.equal(plan(900, 'download', false, 500000).chunkBytes, 500000);
    assert.deepEqual(plan(100, 'upload'), plan(0, 'upload'));
    assert.deepEqual(hooks.selectWindowPlan(120, 1 << 30, 'download', false, 100),
        hooks.selectWindowPlan(120, 1 << 30, 'download'));

    const originalReadableStream = global.ReadableStream;
    try {
        global.ReadableStream = undefined;
        hooks.resetRequestStreamingSupport();
        const upload = hooks.selectWindowPlan(1_000_000, 1 << 30, 'upload');
        assert.equal(upload.chunkBytes, 8 * 1024 * 1024);
        assert.equal(upload.concurrency, 5);
    } finally {
        global.ReadableStream = originalReadableStream;
        hooks.resetRequestStreamingSupport();
    }

    const limited = hooks.selectWindowPlan(1_000_000, 750_000, 'download', true);
    assert.equal(limited.chunkBytes, 750_000);
    assert.equal(limited.windows, 1);
    assert.equal(limited.loadedWindow, 0);
    assert.equal(limited.loadedProbeCount, 3);
}

async function testStreamingUploadBodyIsExactAndBounded() {
    const activity = hooks.createLoadActivity();
    const descriptor = hooks.createStreamingUploadBody((64 * 1024) + 17, activity);
    const reader = descriptor.body.getReader();
    let received = 0;
    let maximumChunk = 0;
    while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        received += value.byteLength;
        maximumChunk = Math.max(maximumChunk, value.byteLength);
    }
    assert.equal(received, (64 * 1024) + 17);
    assert.ok(maximumChunk <= 64 * 1024);
    assert.equal(activity.snapshot().active, 1, 'request remains active until receipt completion');
    descriptor.finish();
    assert.equal(activity.snapshot().active, 0);
}

// A streamed response may already have chunks queued when fetch resolves.
// Its entire body can drain before another timer task is dispatched.
async function testLoadedProbeStartsOnBodyArrival() {
    const activity = hooks.createLoadActivity();
    let calls = 0;
    let stopped = false;
    const probe = async condition => ({ condition, rttMs: ++calls });
    const pending = hooks.runLoadedLatencyProbes('download', 1, activity, probe, () => stopped);
    const token = activity.begin();
    await Promise.resolve(); // Let the waiting probe start.
    await Promise.resolve(); // Let it record the echo before the body drains.
    activity.end(token);
    stopped = true;
    const samples = await pending;
    assert.equal(calls, 1);
    assert.equal(samples[0].loadOverlapped, true);
}

async function testReplacementPrefersFreshLoad() {
    const activity = hooks.createLoadActivity();
    const first = activity.begin();
    let fired = false;
    const next = activity.waitActive(2000, undefined, performance.now()).then(() => { fired = true; });
    await Promise.resolve();
    assert.equal(fired, false, 'existing partial body must not trigger the fresh-start event');
    activity.end(first);
    const second = activity.begin();
    await next;
    assert.equal(fired, true);
    // Continuously active traffic may not emit another start.
    await activity.waitActive(1, undefined, performance.now());
    const pending = activity.waitActive(2000, undefined, performance.now());
    activity.stopWaiting();
    await assert.rejects(pending, /window ended/);
    activity.end(second);
}

async function testLoadedProbeWaitCleanup() {
    const activity = hooks.createLoadActivity();
    const controller = new AbortController();
    const aborted = activity.waitActive(1000, controller.signal);
    controller.abort();
    await assert.rejects(aborted, { name: 'AbortError' });
    await assert.rejects(activity.waitActive(1), /Timed out/);

    const waiting = activity.waitActive();
    activity.stopWaiting();
    await assert.rejects(waiting, /window ended/);

    // The window can close between the wakeup and the probe continuation.
    let stopped = false;
    let sent = 0;
    const pending = hooks.runLoadedLatencyProbes('download', 5, activity,
        async () => { sent++; return { rttMs: 1 }; }, () => stopped);
    const token = activity.begin();
    stopped = true;
    await assert.rejects(pending, /0\/5 continuously-overlapped/);
    assert.equal(sent, 0);
    activity.end(token);
}

async function testLoadedProbeRejectsGapSpanningSample() {
    const activity = hooks.createLoadActivity();
    let token = activity.begin(true);
    let calls = 0;
    const probe = async condition => {
        calls++;
        if (calls === 1) {
            activity.end(token);
            token = activity.begin(true);
        }
        return {
            ts: Date.now(),
            startedAt: Date.now() - 1,
            endedAt: Date.now(),
            rttMs: 10 + calls,
            condition,
            timingSource: 'resource-timing',
            loadOverlapped: false
        };
    };

    try {
        const samples = await hooks.runLoadedLatencyProbes('download', 1, activity, probe);
        assert.equal(samples.length, 1);
        assert.equal(samples[0].loadOverlapped, true);
        assert.equal(samples[0].loadTrackingAccurate, true);
        assert.ok(calls >= 2, 'gap-spanning first probe must be rejected and retried');
    } finally {
        activity.end(token);
    }
}

async function testLoadedProbeAcceptsQuorumWhenWindowStops() {
    const activity = hooks.createLoadActivity();
    const token = activity.begin(true);
    let calls = 0;
    let stopped = false;
    const probe = async condition => {
        calls++;
        if (calls === 3) stopped = true;
        return {
            ts: Date.now(),
            startedAt: Date.now() - 1,
            endedAt: Date.now(),
            rttMs: 10 + calls,
            condition,
            timingSource: 'resource-timing',
            loadOverlapped: false
        };
    };

    try {
        const samples = await hooks.runLoadedLatencyProbes(
            'download',
            5,
            activity,
            probe,
            () => stopped
        );
        assert.equal(samples.length, 3);
        assert.equal(calls, 3);
    } finally {
        activity.end(token);
    }
}

async function testTwoValidProbesAndAGapCannotPass() {
    const activity = hooks.createLoadActivity();
    let token = activity.begin(true);
    let calls = 0;
    try {
        await assert.rejects(hooks.runLoadedLatencyProbes('upload', 5, activity, async condition => {
            if (++calls === 3) {
                // Both snapshots show a transfer, but they belong to different intervals.
                activity.end(token);
                token = activity.begin(true);
            }
            return { condition, rttMs: 5, probeTransport: 'http' };
        }, () => calls === 3), /2\/5 continuously-overlapped probes/);
        assert.equal(calls, 3);
    } finally {
        activity.end(token);
    }
}

function testLiveThroughput() {
    const first = { sizeBytes: 150_000_000, durationMs: 1500 }; // 800 Mbps
    const second = { sizeBytes: 80_000_000, durationMs: 1600 }; // 400 Mbps
    assert.equal(hooks.liveMbps([], 999, 100_000_000), null);
    closeEnough(hooks.liveMbps([], 1000, 100_000_000), 800);
    closeEnough(hooks.liveMbps([first], 100, 5_000_000), 775);
    closeEnough(hooks.liveMbps([first], 1000, 50_000_000), 600);
    closeEnough(hooks.liveMbps([first, second], 0, 0), 480);
    closeEnough(hooks.liveMbps([first, second], 200, 10_000_000), 440);
    closeEnough(hooks.liveMbps([first, second], 2500, 125_000_000), 400);
}

function testReceiverAccounting() {
    const chunk = 7405568;
    const count = (prior, completed, snapshot) => hooks.uploadPreviewBytes(
        prior, completed * chunk, snapshot, { concurrency: 4, chunkBytes: chunk });
    // One receipt can cover four bodies. Three later receipts must not
    // increase the preview again or rewind it even when reordered.
    const seen = 4 * chunk - 65536;
    assert.equal(count(0, 1, seen), seen);
    assert.equal(count(seen, 2, 3 * chunk), seen);
    assert.equal(count(seen, 3, 4 * chunk), 4 * chunk);
    assert.equal(count(4 * chunk, 4, seen), 4 * chunk);
    for (const bad of [undefined, null, -1, NaN, chunk + 0.1, 4 * chunk + 1]) {
        assert.equal(count(0, 1, bad), null);
    }
}

function testWindowPreviewCoalescesAndCancels() {
    const frames = new Map();
    const rendered = [];
    const schedule = global.requestAnimationFrame;
    const cancel = global.cancelAnimationFrame;
    try {
        global.requestAnimationFrame = callback => frames.set(1, callback).size;
        global.cancelAnimationFrame = handle => frames.delete(handle);
        const plan = { windowDurationMs: 1500, windows: 3 };
        const preview = hooks.windowPreview('download', plan, 1, performance.now() - 150,
            (...args) => rendered.push(args), [{ sizeBytes: 150_000_000, durationMs: 1500 }]);
        preview.add(100000);
        preview.add(200000);
        assert.equal(rendered.length, 0);
        assert.equal(frames.size, 1);
        const paint = frames.get(1);
        frames.clear();
        paint();
        const [[direction, rate, progress, total]] = rendered;
        assert.equal(direction, 'download');
        assert.equal(total, 3);
        assert.ok(progress > 1 && progress < 2);
        const elapsed = (progress - 1) * plan.windowDurationMs;
        closeEnough(rate * (elapsed + 1500) / 0.008, 150_300_000, 0.01);
        const next = hooks.windowPreview('upload', plan, 0, performance.now() - 150,
            () => assert.fail('stale paint'), []);
        next.add(1000);
        assert.equal(frames.size, 1);
        next.close();
        assert.equal(frames.size, 0);

        const clock = global.performance;
        try {
            let now = 1000;
            global.performance = { now: () => now };
            const upload = hooks.windowPreview('upload', plan, 0, 0,
                (direction, rate) => closeEnough(rate, 800), []);
            upload.add(100000000);
            now += 250; // holding the frame must not turn 800 into 640
            frames.get(1)();
        } finally {
            global.performance = clock;
        }
    } finally {
        global.requestAnimationFrame = schedule;
        global.cancelAnimationFrame = cancel;
    }
}

async function testFixedUploadBodyIsShared() {
    hooks.setServerCapabilities(1_000_000, 1, 2, 1);
    const originalFetch = global.fetch;
    const originalRequest = global.Request;
    const bodies = [];
    const chunkBytes = 65536;
    try {
        global.Request = undefined;
        hooks.resetRequestStreamingSupport();
        global.fetch = async (url, { body }) => {
            bodies.push(body);
            await new Promise(resolve => setTimeout(resolve, 2));
            return new Response(JSON.stringify({
                ok: true, acceptedBytes: body.size ?? body.byteLength, serverDurationNs: 1_000_000
            }), { headers: { 'Content-Type': 'application/json' } });
        };
        const { sample } = await hooks.runThroughputWindow('upload', {
            chunkBytes, concurrency: 2, windowDurationMs: 30
        }, 0, false);
        assert.ok(bodies.length >= 2);
        assert.ok(bodies.every(body => body === bodies[0]));
        assert.ok(bodies[0] instanceof Blob);
        assert.deepEqual(new Uint8Array(await bodies[0].arrayBuffer()), new Uint8Array(chunkBytes));
        assert.equal(sample.sizeBytes, chunkBytes * bodies.length);
        assert.deepEqual(sample.rejectedTransfers, []);
    } finally {
        global.fetch = originalFetch;
        global.Request = originalRequest;
        hooks.resetRequestStreamingSupport();
    }
}

async function testWindowRepeatsOnlyBoundedRequests() {
    hooks.setServerCapabilities(1_000_000, 1, 2, 1);
    let active = 0;
    let maximumActive = 0;
    let requests = 0;
    const chunkBytes = 64 * 1024;
    const originalFetch = global.fetch;

    global.fetch = async url => {
        const parsed = new URL(url, 'http://test.local');
        assert.equal(Number(parsed.searchParams.get('bytes')), chunkBytes);
        active++;
        maximumActive = Math.max(maximumActive, active);
        requests++;
        await new Promise(resolve => setTimeout(resolve, 2));
        active--;
        return new Response(new Uint8Array(chunkBytes), {
            status: 200,
            headers: {
                'Content-Type': 'application/octet-stream',
                'Content-Length': String(chunkBytes)
            }
        });
    };

    try {
        const { sample, probes } = await hooks.runThroughputWindow('download', {
            chunkBytes,
            concurrency: 3,
            windowDurationMs: 50,
            windows: 1,
            loadedWindow: -1,
            loadedProbeCount: 0,
            direction: 'download'
        }, 0, false);
        assert.deepEqual(probes, []);
        assert.equal(sample.sampleKind, 'window');
        assert.equal(sample.chunkBytes, chunkBytes);
        assert.equal(sample.concurrency, 3);
        assert.equal(sample.requestCount, requests);
        assert.equal(sample.transfers.length, requests, 'every verified transfer remains inspectable');
        assert.equal(sample.transfers.reduce((bytes, transfer) => bytes + transfer.sizeBytes, 0), sample.sizeBytes);
        assert.deepEqual(sample.rejectedTransfers, []);
        assert.equal(sample.sizeBytes, requests * chunkBytes);
        assert.ok(requests > 3, 'workers should repeat requests without per-request timing lookup stalls');
        assert.ok(maximumActive <= 3);
        assert.equal(sample.timingSource, 'aggregate-wall-clock');
    } finally {
        global.fetch = originalFetch;
    }
}


async function testPacketReportConsistencyAndDirectionalConfidence() {
    hooks.validatePacketReport({
        forwardReceived: 995,
        acknowledgementsSent: 990,
        ackSendFailures: 5,
        duplicateFrames: 1,
        invalidFrames: 2
    }, 1000, 988);

    assert.throws(() => hooks.validatePacketReport({
        forwardReceived: 995,
        acknowledgementsSent: 990,
        ackSendFailures: 4,
        duplicateFrames: 0,
        invalidFrames: 0
    }, 1000, 988), /accounting is inconsistent/);

    const throughput = [100, 101, 102].map((mbps, index) => ({
        direction: 'download', mbps, durationMs: 1000, sampleKind: 'window',
        profile: 'window', windowIndex: index, timingSource: 'aggregate-wall-clock'
    }));
    const latency = [];
    for (let index = 0; index < 12; index++) {
        latency.push({ condition: 'unloaded', rttMs: 10 + (index % 2), timingSource: 'resource-timing' });
    }
    for (let index = 0; index < 3; index++) {
        latency.push({
            condition: 'download', rttMs: 15 + index, loadOverlapped: true,
            loadTrackingAccurate: true, timingSource: 'resource-timing'
        });
    }
    const forwardOnly = {
        unavailable: false,
        sent: 1000,
        received: 0,
        forwardLossPercent: 100,
        acknowledgementsSent: 0,
        reverseAcknowledgementLossPercent: null
    };
    const confidence = hooks.assessTestConfidence(throughput, latency, forwardOnly, { uploadExpected: false });
    assert.equal(confidence.metrics.packetTest.completed, false);
    assert.equal(confidence.overallScore, 80);
}

async function testSummaryAndConfidenceParity() {
    const throughputSamples = [
        { direction: 'download', mbps: 5000, durationMs: 100, sampleKind: 'baseline', profile: '1MB' },
        { direction: 'download', mbps: 100, durationMs: 1000, sampleKind: 'window', profile: 'window', timingSource: 'aggregate-wall-clock' },
        { direction: 'download', mbps: 110, durationMs: 1000, sampleKind: 'window', profile: 'window', timingSource: 'aggregate-wall-clock' },
        { direction: 'download', mbps: 120, durationMs: 1000, sampleKind: 'window', profile: 'window', timingSource: 'aggregate-wall-clock' },
        { direction: 'upload', mbps: 50, durationMs: 1000, sampleKind: 'window', profile: 'window', timingSource: 'aggregate-wall-clock' },
        { direction: 'upload', mbps: 60, durationMs: 1000, sampleKind: 'window', profile: 'window', timingSource: 'aggregate-wall-clock' },
        { direction: 'upload', mbps: 70, durationMs: 1000, sampleKind: 'window', profile: 'window', timingSource: 'aggregate-wall-clock' }
    ];
    const latencySamples = [
        { condition: 'unloaded', rttMs: 100, timingSource: 'resource-timing' },
        { condition: 'unloaded', rttMs: 200, timingSource: 'resource-timing' },
        { condition: 'unloaded', rttMs: 10, timingSource: 'resource-timing' },
        { condition: 'unloaded', rttMs: 20, timingSource: 'resource-timing' },
        { condition: 'unloaded', rttMs: 30, timingSource: 'resource-timing' },
        { condition: 'download', rttMs: 10, loadOverlapped: true, loadTrackingAccurate: true, timingSource: 'resource-timing' },
        { condition: 'download', rttMs: 20, loadOverlapped: true, loadTrackingAccurate: true, timingSource: 'resource-timing' },
        { condition: 'download', rttMs: 30, loadOverlapped: true, loadTrackingAccurate: true, timingSource: 'resource-timing' },
        { condition: 'download', rttMs: 10000, loadOverlapped: false, timingSource: 'resource-timing' },
        { condition: 'upload', rttMs: 20, loadOverlapped: true, loadTrackingAccurate: true, timingSource: 'resource-timing' },
        { condition: 'upload', rttMs: 30, loadOverlapped: true, loadTrackingAccurate: true, timingSource: 'resource-timing' },
        { condition: 'upload', rttMs: 40, loadOverlapped: true, loadTrackingAccurate: true, timingSource: 'resource-timing' }
    ];
    const packetLoss = {
        unavailable: false,
        sent: 1000,
        received: 988,
        transactionLossPercent: 1.2,
        forwardSent: 1000,
        forwardReceived: 995,
        forwardLossPercent: 0.5,
        acknowledgementsSent: 995,
        acknowledgementsReceived: 988,
        reverseAcknowledgementLossPercent: (7 / 995) * 100
    };

    hooks.setResults({ throughputSamples, latencySamples, packetLoss });
    const summary = hooks.calculateSummary();
    closeEnough(summary.downloadMbps, 118);
    closeEnough(summary.uploadMbps, 68);
    closeEnough(summary.latencyUnloadedMs, 20);
    closeEnough(summary.jitterMs, 8);
    closeEnough(summary.latencyDownloadMs, 28);
    closeEnough(summary.latencyUploadMs, 38);
    closeEnough(summary.packetLossPercent, 1.2);

    const censored = Array.from({ length: 30 }, () => ({ condition: 'unloaded', rttMs: null, rawRttMs: 0, timingResolutionLimited: true }));
    hooks.setResults({ throughputSamples, latencySamples: [...censored, ...latencySamples], packetLoss });
    closeEnough(hooks.calculateSummary().latencyUnloadedMs, 20);
    closeEnough(hooks.calculateSummary().jitterMs, 8);
    hooks.setResults({ throughputSamples, latencySamples: censored, packetLoss });
    assert.equal(hooks.calculateSummary().latencyUnloadedMs, null);
    assert.equal(hooks.calculateSummary().jitterMs, null);

    // Add enough low-variance unloaded samples for all five confidence gates.
    const highLatency = [];
    for (let index = 0; index < 12; index++) {
        highLatency.push({ condition: 'unloaded', rttMs: 10 + (index % 2), timingSource: 'resource-timing' });
    }
    for (let index = 0; index < 3; index++) {
        highLatency.push(
            { condition: 'download', rttMs: 15 + index, loadOverlapped: true, loadTrackingAccurate: true, timingSource: 'resource-timing' },
            { condition: 'upload', rttMs: 16 + index, loadOverlapped: true, loadTrackingAccurate: true, timingSource: 'resource-timing' }
        );
    }
    const confidence = hooks.assessTestConfidence(throughputSamples.filter(sample => sample.sampleKind === 'window'), highLatency, packetLoss);
    assert.equal(confidence.overall, 'high');
    assert.equal(confidence.overallScore, 100);
    assert.equal(confidence.metrics.sampleCount.adequate, true);
    assert.equal(confidence.metrics.loadedOverlap.complete, true);
    assert.equal(confidence.metrics.timingAccuracy.accurate, true);
    assert.equal(confidence.metrics.packetTest.completed, true);

    const websocketLatency = highLatency.map(sample => ({ ...sample, timingSource: 'websocket-message' }));
    const websocketConfidence = hooks.assessTestConfidence(throughputSamples, websocketLatency, packetLoss);
    assert.equal(websocketConfidence.overallScore, 100);
    assert.equal(websocketConfidence.metrics.timingAccuracy.accurate, true);
    websocketLatency[0].timingResolutionLimited = true;
    websocketLatency[0].rttMs = null;
    const limited = hooks.assessTestConfidence(throughputSamples, websocketLatency, packetLoss);
    assert.deepEqual(limited.metrics.timingAccuracy, {
        accurate: false, fallbackTiming: false, resolutionLimitedSamples: 1
    });
    assert.equal(limited.overallScore, 90);
    assert(!limited.warnings.includes('Some measurements used fallback timing'));
    const short = hooks.assessTestConfidence(throughputSamples, [
        ...websocketLatency.filter(s => s.condition !== 'unloaded'),
        ...Array.from({ length: 20 }, (_, i) => ({
            condition: 'unloaded', timingSource: 'websocket-message',
            timingResolutionLimited: i < 12, rttMs: i < 12 ? null : 1
        }))
    ], packetLoss);
    assert.equal(short.metrics.sampleCount.adequate, false);
    assert.equal(short.metrics.sampleCount.unloadedLatency, 8);
    assert.equal(short.overallScore, 70);
    assert.match(short.warnings.join(' '), /8 of 10 measurable idle RTTs/);
    assert.doesNotMatch(short.warnings.join(' '), /download windows|upload windows/);
    websocketLatency[1].timingSource = 'manual';
    const both = hooks.assessTestConfidence(throughputSamples, websocketLatency, packetLoss);
    assert(both.warnings.includes('Some measurements used fallback timing'));
    assert.deepEqual(both.metrics.timingAccuracy, {
        accurate: false, fallbackTiming: true, resolutionLimitedSamples: 1
    });
}

async function main() {
    await testExactPacketFrames();
    await testSharedStatistics();
    await testBoundedWindowPlans();
    await testStreamingUploadBodyIsExactAndBounded();
    await testLoadedProbeStartsOnBodyArrival();
    await testLoadedProbeWaitCleanup();
    await testReplacementPrefersFreshLoad();
    await testLoadedProbeRejectsGapSpanningSample();
    await testLoadedProbeAcceptsQuorumWhenWindowStops();
    await testTwoValidProbesAndAGapCannotPass();
    await testWindowRepeatsOnlyBoundedRequests();
    testLiveThroughput();
    testReceiverAccounting();
    testWindowPreviewCoalescesAndCancels();
    await testFixedUploadBodyIsShared();
    await testPacketReportConsistencyAndDirectionalConfidence();
    await testSummaryAndConfidenceParity();
    console.log('browser measurement methodology tests passed');
}

main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
