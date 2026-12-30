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

async function test() {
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
