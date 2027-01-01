'use strict';

const assert = require('node:assert/strict');
const { gatherRelayOffer, gatherPacketRelay, waitForPacketChannel } = require('../../web/js/speedtest.js').__test;

function peer(iceGatheringState, type) {
    return {
        iceGatheringState,
        async createOffer() { return { type: 'offer', sdp: 'v=0\r\n' }; },
        async setLocalDescription(offer) {
            this.localDescription = { ...offer, sdp: offer.sdp +
                `a=candidate:123 1 udp 1 192.0.2.1 9000 typ ${type} raddr 0.0.0.0 rport 0\r\n` };
        }
    };
}

// A lost probe or a rejected report must never buy another measurement.
async function directPacketTest() {
    const api = require('../../web/js/speedtest.js');
    const { setServerCapabilities, setResults, runPacketLossTest } = api.__test;
    setServerCapabilities(1048576, 1, 2, 1, 2);
    const previous = { ...api.CONFIG };
    Object.assign(api.CONFIG, { packetLossPackets: 2, packetLossInterval: 1, packetLossExtraWait: 1 });
    const originalPeer = global.RTCPeerConnection;
    const originalFetch = global.fetch;
    const calls = [];
    let accept = true;
    let scenario = 'lost';
    try {
        global.RTCPeerConnection = function (config) {
            assert.deepEqual(config, { iceServers: [], iceTransportPolicy: 'all' });
            return {
                ...peer('complete', 'host'),
                createDataChannel(label, options) {
                    assert.equal(label, 'packet-loss');
                    assert.deepEqual(options, {
                        ordered: false, maxRetransmits: 0,
                        ...(scenario === 'echo' ? { negotiated: true, id: 0 } : {})
                    });
                    return {
                        readyState: 'open',
                        bufferedAmount: scenario === 'backlog' ? 64 * 1200 : 0,
                        send(data) {
                            if (scenario === 'send-failed') throw new Error('local send failure');
                            if (scenario !== 'echo') return;
                            const { sequence } = api.__test.decodePacketFrame(data);
                            const ack = api.__test.encodePacketFrame(sequence, Date.now(), true, Date.now());
                            queueMicrotask(() => {
                                this.onmessage?.({ data: ack });
                                this.onmessage?.({ data: ack });
                            });
                        },
                        close() {}
                    };
                },
                async setRemoteDescription() {},
                async getStats() {
                    // The selected pair takes precedence over another successful check.
                    return new Map([
                        ['other', { type: 'candidate-pair', state: 'succeeded', nominated: true, localCandidateId: 'unused' }],
                        ['unused', { id: 'unused', type: 'local-candidate', candidateType: 'relay', protocol: 'udp' }],
                        ['transport', { type: 'transport', selectedCandidatePairId: 'chosen' }],
                        ['chosen', { type: 'candidate-pair', localCandidateId: 'local', remoteCandidateId: 'server' }],
                        ['local', { id: 'local', type: 'local-candidate', candidateType: 'prflx', protocol: 'udp' }],
                        ['server', { id: 'server', type: 'remote-candidate', candidateType: 'host', protocol: 'udp' }]
                    ]);
                },
                close() {}
            };
        };
        global.fetch = async (url, request) => {
            calls.push(url);
            if (url.endsWith('/offer')) {
                const { negotiated } = JSON.parse(request.body);
                assert.equal(negotiated, scenario === 'echo' ? true : undefined);
                return Response.json({ type: 'answer', sdp: 'v=0', testId: 'id', negotiated });
            }
            if (url.endsWith('/report')) return Response.json({
                ok: accept, protocolVersion: 2, frameSizeBytes: 1200,
                forwardReceived: scenario === 'lost' ? 0 : 2,
                acknowledgementsSent: scenario === 'lost' ? 0 : 2,
                ackBufferedBytes: scenario === 'pending' ? 1200 : 0, duplicateFrames: 0,
                invalidFrames: 0, ackSendFailures: 0
            });
            if (url.endsWith('/cancel')) return new Response(null, { status: 204 });
            throw new Error('unexpected request');
        };
        setResults({ meta: { turnRelayConfigured: false } });
        const lost = await runPacketLossTest();
        assert.equal(lost.path, 'direct-udp');
        assert.equal(lost.forwardLossPercent, 100);
        assert.equal(lost.sent, 2);
        assert.equal(lost.completion, 'quiet');
        assert.deepEqual(calls, ['/api/packet-test/offer', '/api/packet-test/report']);
        calls.length = 0;
        accept = false;
        setResults({ meta: { turnRelayConfigured: true } });
        const rejected = await runPacketLossTest();
        assert.equal(rejected.unavailable, true);
        assert.equal(rejected.path, 'direct-udp');
        assert.equal(rejected.lossPercent, null);
        assert.deepEqual(calls, ['/api/packet-test/offer', '/api/packet-test/report', '/api/packet-test/cancel']);

        accept = true;
        for (scenario of ['echo', 'pending', 'backlog', 'send-failed']) {
            calls.length = 0;
            setResults({ meta: { turnRelayConfigured: true, packetLossNegotiated: scenario === 'echo' } });
            const packet = await runPacketLossTest();
            if (scenario === 'echo') {
                assert.equal(packet.completion, 'acknowledged');
                assert.equal(packet.received, 2);
                assert.equal(packet.submitted, 2);
                assert.equal(packet.lossPercent, 0);
            } else {
                assert.equal(packet.unavailable, true);
                assert.equal(packet.lossPercent, null);
                assert.equal(packet.completion, scenario === 'send-failed' ? 'send-failed' : 'backlog');
                assert.equal(packet.sendFailures, scenario === 'send-failed' ? 1 : 0);
            }
            const submitted = scenario === 'echo' || scenario === 'pending';
            assert.deepEqual(calls, ['/api/packet-test/offer',
                submitted ? '/api/packet-test/report' : '/api/packet-test/cancel']);
        }
    } finally {
        if (originalPeer === undefined) delete global.RTCPeerConnection;
        else global.RTCPeerConnection = originalPeer;
        global.fetch = originalFetch;
        Object.assign(api.CONFIG, previous);
    }
}

// Deliver timers manually. No sleeps, scheduling tolerances or network mocks.
async function probePacing() {
    const { sendPacketTrain } = require('../../web/js/speedtest.js').__test;
    const saved = { performance, setTimeout, clearTimeout };
    const dc = { readyState: 'open' };
    let now = 0, timer;
    const create = () => ({
        through: 0, advanced: 0, baseline: Infinity, latest: 0, sendTimes: new Map(),
        pacing: { windowWaits: 0, bufferWaits: 0, maxSendGapMs: 0, sendDurationMs: 0 }
    });
    function tick(time) {
        now = time;
        const current = timer;
        timer = undefined;
        current.fn();
    }
    try {
        global.performance = { now: () => now };
        global.setTimeout = (fn, delay) => {
            assert.equal(timer, undefined);
            return (timer = { fn, at: now + delay });
        };
        global.clearTimeout = id => { if (timer === id) timer = undefined; };
        const state = create();
        const train = sendPacketTrain(dc, state, 38, (i, t) => state.sendTimes.set(i, t));
        assert.equal(state.sendTimes.size, 1);
        // ACK wakes a due send even though the timer callback is delayed.
        now = 12;
        state.notify();
        assert.equal(state.sendTimes.size, 2);
        tick(14);
        assert.equal(timer.at, 20);
        tick(200);
        assert.equal(state.sendTimes.size, 6, 'cap catch-up after a long stall');
        Object.assign(state, { through: 2, latest: 500, baseline: 20, advanced: now });
        while (state.sendTimes.size < 36) tick(timer.at);
        tick(timer.at);
        assert.equal(state.sendTimes.size, 36);
        assert.equal(state.pacing.windowWaits, 1);
        // An echo beyond a missing sequence unblocks the window.
        state.through = 36;
        state.advanced = now;
        state.notify();
        assert.equal(state.sendTimes.size, 37);
        tick(timer.at);
        await train;
        assert.equal(timer, undefined);
        assert.equal(state.pacing.maxSendGapMs, 188);

        // With no replies or a high steady RTT there is no evidence of
        // queue growth. Preserve the full send rate even with a large lead.
        for (const baseline of [Infinity, 800]) {
            const steady = create();
            if (isFinite(baseline)) Object.assign(steady, { baseline, latest: baseline, through: 1 });
            const start = now;
            const run = sendPacketTrain(dc, steady, 100, (i, t) => steady.sendTimes.set(i, t));
            for (let i = 1; i < 100; i++) tick(timer.at);
            await run;
            assert.equal(now - start, 990);
            assert.equal(steady.pacing.windowWaits, 0);
            assert.equal(steady.sendTimes.size, 100);
            assert.equal(timer, undefined);
        }

        const buffered = create();
        dc.bufferedAmount = 48 * 1200;
        const draining = sendPacketTrain(dc, buffered, 2, (i, t) => buffered.sendTimes.set(i, t));
        assert.equal(buffered.sendTimes.size, 0);
        assert.equal(buffered.pacing.bufferWaits, 1);
        assert.equal(dc.bufferedAmountLowThreshold, 48 * 1200 - 1);
        now += 250;
        dc.bufferedAmount = 47 * 1200;
        dc.onbufferedamountlow();
        assert.equal(buffered.sendTimes.size, 1);
        assert.equal(timer.at, now + 10);
        tick(timer.at);
        await draining;
        assert.equal(dc.bufferedAmountLowThreshold, 0);
        assert.equal(dc.onbufferedamountlow, null);
        // Chrome can queue a valid echo ahead of bufferedamountlow.
        // Only an advancing reply releases a single already due slot.
        const delayed = create();
        dc.bufferedAmount = 0;
        const credits = sendPacketTrain(dc, delayed, 4, (i, t) => delayed.sendTimes.set(i, t));
        dc.bufferedAmount = 48 * 1200;
        tick(timer.at);
        now += 500;
        delayed.notify(false);
        assert.equal(delayed.sendTimes.size, 1);
        delayed.notify(true);
        assert.equal(delayed.sendTimes.size, 2);
        assert.equal(timer.at, now + 10);
        tick(timer.at);
        dc.bufferedAmount = 63 * 1200;
        delayed.notify(true);
        assert.equal(delayed.sendTimes.size, 2, 'keep space below the hard limit');
        dc.bufferedAmount = 0;
        dc.onbufferedamountlow();
        tick(timer.at);
        await credits;
        assert.equal(delayed.sendTimes.size, 4);

        const stuck = create();
        dc.bufferedAmount = 48 * 1200;
        const blocked = sendPacketTrain(dc, stuck, 2, () => assert.fail('submitted into a full queue'));
        tick(timer.at);
        await assert.rejects(blocked, /backlog/);
        assert(stuck.backlog);

        // An ACK at the deadline must not extend a stuck queue's life,
        // even when its callback runs before the expired timer.
        const expired = create();
        dc.bufferedAmount = 0;
        const late = sendPacketTrain(dc, expired, 2, (i, t) => expired.sendTimes.set(i, t));
        dc.bufferedAmount = 48 * 1200;
        tick(timer.at);
        now = timer.at;
        expired.notify(true);
        await assert.rejects(late, /backlog/);
        assert.equal(expired.sendTimes.size, 1);
        assert.equal(timer, undefined);
        dc.bufferedAmount = 0;

        const stale = create();
        Object.assign(stale, { baseline: 20, latest: 500, through: 1, advanced: now });
        const run = sendPacketTrain(dc, stale, 36, (i, t) => stale.sendTimes.set(i, t));
        for (let i = 1; i <= 35; i++) tick(timer.at);
        assert.equal(stale.sendTimes.size, 35);
        assert.equal(timer.at, stale.advanced + 1000);
        tick(timer.at);
        await run;
        assert.equal(stale.sendTimes.size, 36);
        assert.equal(timer, undefined);
    } finally {
        Object.assign(global, saved);
    }
}

async function test() {
    await probePacing();
    await directPacketTest();
    // Chromium may have a relay in its SDP but stay in gathering until
    // connectivity checks have started. Waiting for complete deadlocks here.
    const stuck = peer('gathering', 'relay');
    assert.match((await gatherRelayOffer(stuck)).sdp, /typ relay/);
    assert.equal(stuck.onicecandidate, null);
    assert.equal(stuck.onicegatheringstatechange, null);

    const ready = peer('complete', 'relay');
    assert.equal(await gatherRelayOffer(ready), ready.localDescription);
    for (const type of ['host', 'srflx']) {
        await assert.rejects(gatherRelayOffer(peer('complete', type)), /No TURN relay/);
    }
    // A browser that declines UDP can finish ICE without any error events.
    const silent = {};
    const udp = ['turn:192.0.2.24:3478?transport=udp'];
    await assert.rejects(gatherRelayOffer(peer('complete', 'host'), undefined, udp, silent),
        /browser or proxy restricts WebRTC UDP/);
    assert.deepEqual(silent.transports, ['udp']);
    assert.deepEqual(silent.errorCodes, []);
    assert.equal(silent.state, 'complete');
    assert.equal(silent.relayCandidates, 0);
    assert.equal(silent.timedOut, false);
    assert.ok(silent.durationMs >= 0);
    assert.doesNotMatch(JSON.stringify(silent), /192\.0\.2|candidate:/);

    const credentials = { servers: udp, tcpFallback: 'turn:192.0.2.24:3478?transport=tcp' };
    const original = global.RTCPeerConnection;
    try {
        const calls = [];
        let closed = 0;
        let authFailure = false;
        global.RTCPeerConnection = function (config) {
            const urls = config.iceServers[0].urls;
            calls.push(urls);
            assert.equal(config.iceTransportPolicy, 'relay');
            const pc = peer('complete', 'host');
            pc.createDataChannel = () => ({});
            pc.close = () => { closed++; };
            const apply = pc.setLocalDescription;
            pc.setLocalDescription = async offer => {
                await apply.call(pc, offer);
                if (authFailure) pc.onicecandidateerror({ errorCode: 401 });
            };
            return pc;
        };
        const stopped = new AbortController();
        stopped.abort();
        await assert.rejects(gatherPacketRelay(credentials, stopped.signal, {}), { name: 'AbortError' });
        assert.equal(calls.length, 0);
        authFailure = true;
        await assert.rejects(gatherPacketRelay(credentials, undefined, {}), /ICE error 401/);
        assert.deepEqual(calls, [udp], 'do not use TCP to repeat failed TURN authentication');
        authFailure = false;
        const attempts = {};
        await assert.rejects(gatherPacketRelay(credentials, undefined, attempts), /No TURN relay/);
        assert.deepEqual(calls, [udp, udp, [credentials.tcpFallback]]);
        assert.equal(closed, 3);
        assert.equal(attempts.relayCandidates, 0);
        assert.equal(attempts.tcpFallback.relayCandidates, 0);
        assert.doesNotMatch(JSON.stringify(attempts), /192\.0\.2|candidate:/);
    } finally {
        if (original === undefined) delete global.RTCPeerConnection;
        else global.RTCPeerConnection = original;
    }

    const mixed = {};
    await assert.rejects(gatherRelayOffer(peer('complete', 'host'), undefined,
        [...udp, 'turn:example.test?transport=tcp', 'turns:example.test'], mixed),
        /^Error: No TURN relay candidate gathered$/);
    assert.deepEqual(mixed.transports, ['udp', 'tcp', 'tls']);

    // The relay event can precede resolution of setLocalDescription. Wait
    // for the actual SDP to contain the relay, even if ICE reports complete.
    const late = peer('complete', 'host');
    const set = late.setLocalDescription;
    late.setLocalDescription = async offer => {
        await set.call(late, offer);
        late.onicecandidate({ candidate: { type: 'relay' } });
        setImmediate(() => {
            late.localDescription.sdp = late.localDescription.sdp.replace('typ host', 'typ relay');
            late.onicecandidate({ candidate: null });
        });
    };
    const trace = {};
    assert.match((await gatherRelayOffer(late, undefined, udp, trace)).sdp, /typ relay/);
    assert.equal(trace.relayEvents, 1);
    assert.equal(trace.relayCandidates, 1);
    assert.equal(late.onicecandidate, null);

    const empty = peer('gathering', 'host');
    const failed = gatherRelayOffer(empty, undefined, ['turn:127.0.0.1:3478?transport=udp']);
    await new Promise(resolve => setImmediate(resolve));
    empty.onicecandidateerror({ errorCode: 701 });
    empty.iceGatheringState = 'complete';
    empty.onicegatheringstatechange();
    await assert.rejects(failed, /ICE error 701.*loopback address/);
    const remote = peer('gathering', 'host');
    const diagnostics = {};
    const unavailable = gatherRelayOffer(remote, undefined, udp, diagnostics);
    await new Promise(resolve => setImmediate(resolve));
    remote.onicecandidateerror({ errorCode: 701, url: 'private.example', errorText: 'sensitive' });
    remote.onicecandidateerror({ errorCode: 701 });
    remote.iceGatheringState = 'complete';
    remote.onicegatheringstatechange();
    await assert.rejects(unavailable, /ICE error 701.*TURN port/);
    assert.deepEqual(diagnostics.errorCodes, [701]);
    assert.doesNotMatch(JSON.stringify(diagnostics), /private|sensitive/);

    const controller = new AbortController();
    const gathering = gatherRelayOffer(stuck, controller.signal);
    await new Promise(resolve => setImmediate(resolve));
    controller.abort();
    await assert.rejects(gathering, { name: 'AbortError' });
    assert.equal(stuck.onicecandidateerror, null);

    await waitForPacketChannel(ready, { readyState: 'open' });
    const dc = { readyState: 'connecting' };
    const opening = waitForPacketChannel(ready, dc);
    dc.onopen();
    await opening;
    assert.equal(dc.onopen, null);
    assert.equal(ready.oniceconnectionstatechange, null);
    await assert.rejects(waitForPacketChannel({ iceConnectionState: 'failed' }, dc), /ICE connection failed/);
    await assert.rejects(waitForPacketChannel(ready, dc, controller.signal), { name: 'AbortError' });
    console.log('TURN relay offers and packet channel lifecycle passed');
}

test().catch(error => { console.error(error); process.exitCode = 1; });
