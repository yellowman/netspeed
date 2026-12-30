'use strict';

const assert = require('node:assert/strict');
const { gatherRelayOffer, waitForPacketChannel } = require('../../web/js/speedtest.js').__test;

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
    const empty = peer('gathering', 'host');
    const failed = gatherRelayOffer(empty, undefined, ['turn:127.0.0.1:3478?transport=udp']);
    await new Promise(resolve => setImmediate(resolve));
    empty.onicecandidateerror({ errorCode: 701 });
    empty.iceGatheringState = 'complete';
    empty.onicegatheringstatechange();
    await assert.rejects(failed, /ICE error 701.*loopback address/);
    const remote = peer('gathering', 'host');
    const unavailable = gatherRelayOffer(remote, undefined, ['turn:192.0.2.2:3478?transport=udp']);
    await new Promise(resolve => setImmediate(resolve));
    remote.onicecandidateerror({ errorCode: 701 });
    remote.iceGatheringState = 'complete';
    remote.onicegatheringstatechange();
    await assert.rejects(unavailable, /ICE error 701.*TURN port/);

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
