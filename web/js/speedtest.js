/**
 * Speedtest measurement module
 * Handles download, upload, latency, and packet loss tests
 */

const SpeedTest = (function() {
    'use strict';

    const HTTPTransport = (typeof globalThis !== 'undefined' && globalThis.NetspeedHTTPTransport)
        || (typeof require === 'function' ? require('./http_transport.js') : null);
    if (!HTTPTransport) throw new Error('NetspeedHTTPTransport must be loaded before speedtest.js');

    // Small verified baselines estimate capacity. Headline throughput comes
    // from repeated bounded requests inside fixed-duration windows; no profile
    // can request or allocate gigabytes merely because the baseline was fast.
    const ALL_DOWNLOAD_PROFILES = {
        '100kB': { bytes: 100 * 1000, runs: 3 },
        '1MB':   { bytes: 1 * 1000 * 1000, runs: 3 }
    };

    const ALL_UPLOAD_PROFILES = {
        '100kB': { bytes: 100 * 1000, runs: 3 },
        '1MB':   { bytes: 1 * 1000 * 1000, runs: 3 }
    };

    const LEGACY_SERVER_TRANSFER_LIMIT_BYTES = 100 * 1000 * 1000;
    const WEB_DOWNLOAD_FALLBACK_MEMORY_LIMIT_BYTES = 100 * 1000 * 1000;
    const WEB_UPLOAD_FALLBACK_CHUNK_BYTES = 8 * 1024 * 1024;
    const MIN_WINDOW_CHUNK_BYTES = 100 * 1000;
    const MAX_WINDOW_CHUNK_BYTES = 256 * 1024 * 1024;
    const TARGET_REQUEST_DURATION_MS = 250;
    const LOADED_PROBE_SPACING_MS = 25;
    const WINDOW_DURATION_MS = 1500;
    const WINDOW_COUNT = 3;
    const LOADED_WINDOW_INDEX = 1;
    const MAX_BROWSER_CONCURRENCY = 6;

    const REQUIRED_MEASUREMENT_PROTOCOL_VERSION = 2;
    const REQUIRED_UPLOAD_RECEIPT_VERSION = 1;
    const REQUIRED_PACKET_LOSS_FRAME_VERSION = 1;
    const PACKET_FRAME_SIZE = 1200;
    const PACKET_FRAME_HEADER_SIZE = 32;
    const PACKET_FRAME_VERSION = 1;
    const PACKET_FRAME_PROBE = 1;
    const PACKET_FRAME_ACK = 2;
    const PACKET_FRAME_MAGIC = [0x4e, 0x53, 0x50, 0x4c]; // NSPL

    const MAX_UPLOAD_RECEIPT_BYTES = 64 * 1024;
    const MAX_PACKET_REPORT_BYTES = 64 * 1024;
    const MAX_TURN_CREDENTIAL_BYTES = 64 * 1024;
    const MAX_SIGNALING_BODY_BYTES = 1024 * 1024;
    const MAX_META_BODY_BYTES = 1024 * 1024;
    const MAX_LOCATIONS_BODY_BYTES = 1024 * 1024;

    // Firefox and privacy-hardened browsers may quantize performance.now(). A
    // very fast local WebSocket echo can therefore begin and end in the same
    // clock tick. Preserve the raw observation as censored, without inventing
    // a numeric RTT or letting it bias median/jitter and quality statistics.

    let serverMaxTransferBytes = LEGACY_SERVER_TRANSFER_LIMIT_BYTES;
    let serverMaxConcurrentTransfersPerClient = 24;
    let measurementProtocolVersion = 0;
    let uploadReceiptVersion = 0;
    let packetLossFrameVersion = 0;
    let requestStreamingSupport;
    let measurementSelection = HTTPTransport.legacySelection();
    let transportEvidence = null;
    let websocketLatency = null;

    // Active plans are exposed for diagnostics. They contain bounded chunks and
    // concurrency rather than the former giant profile table.
    const DOWNLOAD_PROFILES = { ...ALL_DOWNLOAD_PROFILES };
    const UPLOAD_PROFILES = { ...ALL_UPLOAD_PROFILES };

    const CONFIG = {
        latencyProbes: 20,
        loadedLatencyProbes: 5,
        packetLossPackets: 1000,
        packetLossInterval: 10,
        packetLossExtraWait: 3000
    };


    function accessToken() {
        if (typeof globalThis === 'undefined') return '';
        const value = globalThis.NETSPEED_CONFIG?.accessToken;
        return typeof value === 'string' ? value.trim() : '';
    }

    function browserPageURL() {
        if (typeof window !== 'undefined' && window.location) {
            if (typeof window.location.href === 'string' && window.location.href) return window.location.href;
            if (typeof window.location.origin === 'string' && window.location.origin) return `${window.location.origin}/`;
        }
        return 'http://localhost/';
    }

    function configuredAPIBaseURL() {
        if (typeof globalThis === 'undefined') return '';
        const configured = globalThis.NETSPEED_CONFIG?.apiBaseUrl;
        if (configured === undefined || configured === null || String(configured).trim() === '') return '';

        const parsed = new URL(String(configured).trim(), browserPageURL());
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            throw new Error(`NETSPEED_CONFIG.apiBaseUrl must use http or https: ${parsed.protocol}`);
        }
        if (parsed.username || parsed.password || parsed.search || parsed.hash) {
            throw new Error('NETSPEED_CONFIG.apiBaseUrl cannot contain credentials, query parameters, or a fragment');
        }
        if (!parsed.pathname.endsWith('/')) parsed.pathname += '/';
        return parsed.href;
    }

    function apiURL(path) {
        const relativePath = String(path).replace(/^\/+/, '');
        const base = configuredAPIBaseURL();
        if (!base) return `/${relativePath}`;
        return new URL(relativePath, base).href;
    }

    function requestCredentialsMode() {
        if (typeof globalThis === 'undefined') return 'same-origin';
        const configured = globalThis.NETSPEED_CONFIG?.credentials;
        if (configured === 'omit' || configured === 'same-origin' || configured === 'include') return configured;
        if (globalThis.NETSPEED_CONFIG?.includeCredentials === true) return 'include';
        return 'same-origin';
    }

    function requestOptions(options = {}) {
        return { ...options, credentials: requestCredentialsMode() };
    }

    function xhrCanHonorCredentials(url) {
        const mode = requestCredentialsMode();
        if (mode !== 'omit') return true;
        // XHR cannot suppress cookies on a same-origin request. In that one
        // case use Fetch so credentials:'omit' remains truthful, even though a
        // non-streaming browser must then mark upload-load timing imprecise.
        return new URL(url, browserPageURL()).origin !== new URL(browserPageURL()).origin;
    }

    function authenticatedHeaders(base = {}) {
        const headers = { ...base };
        const token = accessToken();
        if (token) headers.Authorization = `Bearer ${token}`;
        return headers;
    }

    function measurementHeaders(base = {}, upload = false) {
        return authenticatedHeaders(HTTPTransport.measurementRequestHeaders(base, upload));
    }

    function websocketURL(path) {
        const parsed = new URL(apiURL(path), browserPageURL());
        if (parsed.protocol === 'http:') parsed.protocol = 'ws:';
        else if (parsed.protocol === 'https:') parsed.protocol = 'wss:';
        else throw new Error(`WebSocket ping endpoint must resolve from HTTP(S), got ${parsed.protocol}`);
        return parsed.href;
    }

    function websocketPayload(sequence) {
        const payload = new Uint8Array(HTTPTransport.WEBSOCKET_PING_PAYLOAD_BYTES);
        payload.set([0x4e, 0x53, 0x50, 0x31], 0); // NSP1
        new DataView(payload.buffer).setUint32(4, Number(sequence) >>> 0, false);
        const suffix = payload.subarray(8);
        const cryptoObject = typeof globalThis !== 'undefined' ? globalThis.crypto : null;
        if (cryptoObject && typeof cryptoObject.getRandomValues === 'function') {
            cryptoObject.getRandomValues(suffix);
        } else {
            for (let index = 0; index < suffix.length; index++) suffix[index] = Math.floor(Math.random() * 256);
        }
        return payload;
    }

    function websocketPayloadKey(payload) {
        return Array.from(payload, value => value.toString(16).padStart(2, '0')).join('');
    }

    function asWebSocketBytes(data) {
        if (data instanceof ArrayBuffer) return Promise.resolve(new Uint8Array(data));
        if (ArrayBuffer.isView(data)) {
            return Promise.resolve(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
        }
        if (data && typeof data.arrayBuffer === 'function') {
            return data.arrayBuffer().then(buffer => new Uint8Array(buffer));
        }
        return Promise.reject(new Error('WebSocket ping returned a non-binary message'));
    }

    function updateWebSocketEvidence(manager) {
        if (!transportEvidence || !manager) return;
        const status = manager.status();
        Object.assign(transportEvidence.latency.webSocket, status);
        if (status.disabled && status.closeReason) {
            transportEvidence.latency.fallbackUsed = true;
            transportEvidence.latency.fallbackReason = status.closeReason;
            transportEvidence.latency.activeTransport = 'http';
            transportEvidence.latency.probeTransport = 'http';
            transportEvidence.latency.probeMethod = measurementSelection.latencyMethod;
            transportEvidence.latency.probePath = measurementSelection.latencyPath;
        }
    }

    function createWebSocketLatencyManager(selection) {
        if (!selection.webSocketPingPath) return null;

        const state = {
            socket: null,
            connectPromise: null,
            readyPromise: null,
            pending: new Map(),
            disabled: false,
            closeReason: '',
            intentionallyClosed: false,
            connections: 0,
            warmups: 0,
            successfulPings: 0,
            timingResolutionLimitedMessages: 0
        };
        const WebSocketConstructor = typeof globalThis !== 'undefined' ? globalThis.WebSocket : undefined;

        function errorWithName(message, name = 'Error') {
            const error = new Error(message);
            error.name = name;
            return error;
        }

        function rejectPending(error) {
            for (const pending of state.pending.values()) {
                clearTimeout(pending.timer);
                if (pending.signal && pending.abortHandler) pending.signal.removeEventListener('abort', pending.abortHandler);
                pending.reject(error);
            }
            state.pending.clear();
        }

        function takePending(key) {
            const pending = state.pending.get(key);
            if (!pending) return null;
            state.pending.delete(key);
            clearTimeout(pending.timer);
            if (pending.signal && pending.abortHandler) pending.signal.removeEventListener('abort', pending.abortHandler);
            return pending;
        }

        function disable(reason) {
            if (!state.disabled) {
                state.disabled = true;
                state.closeReason = String(reason || 'WebSocket latency unavailable');
            }
            const error = new Error(state.closeReason);
            rejectPending(error);
            if (state.socket && state.socket.readyState < 2) {
                try { state.socket.close(1000, 'HTTP fallback'); } catch (_) {}
            }
            updateWebSocketEvidence(manager);
            return error;
        }

        if (typeof WebSocketConstructor !== 'function') {
            state.disabled = true;
            state.closeReason = 'WebSocket API unavailable';
        } else if (accessToken()) {
            state.disabled = true;
            state.closeReason = 'browser WebSocket API cannot attach the configured bearer token';
        } else if (requestCredentialsMode() === 'omit') {
            state.disabled = true;
            state.closeReason = "browser WebSocket API cannot guarantee credentials:'omit'";
        } else if (requestCredentialsMode() === 'same-origin') {
            const target = new URL(websocketURL(selection.webSocketPingPath));
            const credentialOrigin = `${target.protocol === 'wss:' ? 'https:' : 'http:'}//${target.host}`;
            if (credentialOrigin !== new URL(browserPageURL()).origin) {
                state.disabled = true;
                state.closeReason = "browser WebSocket API cannot guarantee credentials:'same-origin' for a cross-origin endpoint";
            }
        }

        async function connect(signal) {
            if (state.disabled) throw new Error(state.closeReason);
            if (signal?.aborted) throw errorWithName('WebSocket ping aborted', 'AbortError');
            if (state.socket && state.socket.readyState === 1) return state.socket;
            if (state.connectPromise) return state.connectPromise;

            state.connectPromise = new Promise((resolve, reject) => {
                let settled = false;
                let socket;
                const finish = (error) => {
                    if (settled) return;
                    settled = true;
                    clearTimeout(timer);
                    if (signal && abortHandler) signal.removeEventListener('abort', abortHandler);
                    if (error) reject(error);
                    else resolve(socket);
                };
                const abortHandler = signal ? () => {
                    try { socket?.close(); } catch (_) {}
                    finish(errorWithName('WebSocket ping aborted', 'AbortError'));
                } : null;
                const timer = setTimeout(() => {
                    try { socket?.close(); } catch (_) {}
                    finish(new Error('WebSocket upgrade timed out'));
                }, 5000);
                if (signal && abortHandler) signal.addEventListener('abort', abortHandler, { once: true });

                try {
                    socket = new WebSocketConstructor(websocketURL(selection.webSocketPingPath), selection.webSocketPingProtocol);
                    state.socket = socket;
                    socket.binaryType = 'arraybuffer';
                } catch (error) {
                    finish(error);
                    return;
                }
                socket.onopen = () => {
                    if (socket.protocol !== selection.webSocketPingProtocol) {
                        try { socket.close(1002, 'subprotocol mismatch'); } catch (_) {}
                        finish(new Error(`WebSocket server selected protocol ${JSON.stringify(socket.protocol)}; expected ${JSON.stringify(selection.webSocketPingProtocol)}`));
                        return;
                    }
                    state.connections++;
                    finish(null);
                    updateWebSocketEvidence(manager);
                };
                socket.onerror = () => finish(new Error('WebSocket upgrade or transport failed'));
                socket.onclose = event => {
                    state.socket = null;
                    if (!state.intentionallyClosed && !state.disabled) {
                        disable(`WebSocket closed${event?.code ? ` with code ${event.code}` : ''}${event?.reason ? `: ${event.reason}` : ''}`);
                    }
                };
                socket.onmessage = event => {
                    asWebSocketBytes(event.data).then(bytes => {
                        if (bytes.length !== selection.webSocketPingPayloadBytes ||
                            bytes[0] !== 0x4e || bytes[1] !== 0x53 || bytes[2] !== 0x50 || bytes[3] !== 0x31) {
                            throw new Error('WebSocket ping returned an invalid binary payload');
                        }
                        const key = websocketPayloadKey(bytes);
                        const pending = state.pending.get(key);
                        if (!pending) throw new Error('WebSocket ping returned an unknown or stale nonce');
                        const endedPerformance = performance.now();
                        const endedAt = Date.now();
                        const rawRttMs = endedPerformance - pending.startedPerformance;
                        if (!Number.isFinite(rawRttMs) || rawRttMs < 0) {
                            throw new Error(`Invalid WebSocket latency duration: ${rawRttMs}`);
                        }
                        const timingResolutionLimited = rawRttMs === 0;
                        const rttMs = timingResolutionLimited ? null : rawRttMs;

                        // Do not remove the request from state.pending until all
                        // validation has succeeded. If parsing or timing fails,
                        // disable() below must still be able to reject this exact
                        // promise so the caller can fall back to HTTP instead of
                        // hanging forever.
                        if (takePending(key) !== pending) {
                            throw new Error('WebSocket ping pending state changed before completion');
                        }
                        if (timingResolutionLimited) state.timingResolutionLimitedMessages++;
                        pending.resolve({
                            rttMs,
                            rawRttMs,
                            timingResolutionLimited,
                            startedAt: pending.startedAt,
                            endedAt
                        });
                    }).catch(error => disable(error.message || String(error)));
                };
            }).catch(error => {
                if (error?.name === 'AbortError') throw error;
                throw disable(`WebSocket latency upgrade failed: ${error.message || String(error)}`);
            }).finally(() => {
                state.connectPromise = null;
            });
            return state.connectPromise;
        }

        async function send(sequence, signal) {
            const socket = await connect(signal);
            if (signal?.aborted) throw errorWithName('WebSocket ping aborted', 'AbortError');
            const payload = websocketPayload(sequence);
            const key = websocketPayloadKey(payload);
            return new Promise((resolve, reject) => {
                const startedAt = Date.now();
                const startedPerformance = performance.now();
                const abortHandler = signal ? () => {
                    const pending = takePending(key);
                    if (!pending) return;
                    pending.reject(errorWithName('WebSocket ping aborted', 'AbortError'));
                } : null;
                const timer = setTimeout(() => {
                    const pending = takePending(key);
                    if (!pending) return;
                    pending.reject(disable('WebSocket ping message timed out'));
                }, 10000);
                state.pending.set(key, { resolve, reject, timer, signal, abortHandler, startedAt, startedPerformance });
                if (signal && abortHandler) signal.addEventListener('abort', abortHandler, { once: true });
                try {
                    socket.send(payload);
                } catch (error) {
                    const pending = takePending(key);
                    if (pending) pending.reject(disable(`WebSocket ping send failed: ${error.message || String(error)}`));
                }
            });
        }

        async function warm(signal) {
            if (state.disabled) throw new Error(state.closeReason);
            if (!state.readyPromise) {
                state.readyPromise = send(0xffffffff, signal).then(() => {
                    state.warmups++;
                    updateWebSocketEvidence(manager);
                }).catch(error => {
                    state.readyPromise = null;
                    if (error?.name === 'AbortError') throw error;
                    throw disable(`WebSocket latency warmup failed: ${error.message || String(error)}`);
                });
            }
            return state.readyPromise;
        }

        const manager = {
            async warm(signal) {
                await warm(signal);
                return {
                    connectionReused: true,
                    connectionSetupMs: 0,
                    connectionReuseEvidence: 'persistent-websocket-warmup',
                    connectionSetupExcluded: true,
                    probeTransport: 'websocket',
                    probeMethod: 'MESSAGE',
                    probePath: selection.webSocketPingPath,
                    webSocketProtocol: selection.webSocketPingProtocol
                };
            },
            async measure(condition, sequence, signal) {
                await warm(signal);
                let measured;
                try {
                    measured = await send(sequence, signal);
                } catch (error) {
                    if (error?.name === 'AbortError') throw error;
                    throw disable(`WebSocket latency message failed: ${error.message || String(error)}`);
                }
                state.successfulPings++;
                updateWebSocketEvidence(manager);
                return {
                    ts: measured.endedAt,
                    startedAt: measured.startedAt,
                    endedAt: measured.endedAt,
                    rttMs: measured.rttMs,
                    rawRttMs: measured.rawRttMs,
                    timingResolutionLimited: measured.timingResolutionLimited,
                    condition,
                    loadOverlapped: false,
                    timingSource: 'websocket-message',
                    connectionReused: true,
                    connectionSetupMs: 0,
                    connectionReuseEvidence: 'persistent-websocket-message',
                    connectionSetupExcluded: true,
                    probeTransport: 'websocket',
                    probeMethod: 'MESSAGE',
                    probePath: selection.webSocketPingPath,
                    webSocketProtocol: selection.webSocketPingProtocol
                };
            },
            status() {
                return {
                    advertised: true,
                    path: selection.webSocketPingPath,
                    protocol: selection.webSocketPingProtocol,
                    payloadBytes: selection.webSocketPingPayloadBytes,
                    connections: state.connections,
                    warmups: state.warmups,
                    successfulPings: state.successfulPings,
                    timingResolutionLimitedMessages: state.timingResolutionLimitedMessages,
                    disabled: state.disabled,
                    closeReason: state.closeReason
                };
            },
            fallbackReason() { return state.closeReason; },
            disabled() { return state.disabled; },
            close() {
                state.intentionallyClosed = true;
                rejectPending(errorWithName('WebSocket ping closed', 'AbortError'));
                if (state.socket) {
                    try { state.socket.close(1000, 'test complete'); } catch (_) {}
                }
                state.socket = null;
                updateWebSocketEvidence(manager);
            }
        };
        updateWebSocketEvidence(manager);
        return manager;
    }

    function closeWebSocketLatency() {
        if (websocketLatency) websocketLatency.close();
        websocketLatency = null;
    }

    function configuredTransportPreferences() {
        const config = typeof globalThis !== 'undefined' ? globalThis.NETSPEED_CONFIG : undefined;
        return HTTPTransport.preferencesFromConfig(config);
    }

    function createTransportEvidence(selection) {
        return {
            contract: selection.legacyFallback ? 'measurement-protocol-v2-legacy-http' : 'netspeed-http-v1',
            capabilitySource: selection.legacyFallback ? 'legacy-defaults' : 'measurementCapabilities',
            selection: HTTPTransport.cloneSelection(selection),
            requestControls: {
                cacheControl: HTTPTransport.CACHE_CONTROL,
                pragma: 'no-cache',
                uploadContentEncoding: 'identity',
                acceptEncoding: 'browser-managed',
                acceptEncodingNote: 'Fetch does not permit script control of Accept-Encoding; response Content-Encoding is verified instead.'
            },
            responseVerifications: {
                download: 0,
                upload: 0,
                latency: 0,
                lastDownload: null,
                lastUpload: null,
                lastLatency: null
            },
            latency: {
                preferredTransport: selection.preferredLatencyTransport || 'http',
                activeTransport: selection.webSocketPingPath ? 'websocket' : 'http',
                probeTransport: selection.webSocketPingPath ? 'websocket' : 'http',
                probeMethod: selection.webSocketPingPath ? 'MESSAGE' : selection.latencyMethod,
                probePath: selection.webSocketPingPath || selection.latencyPath,
                warmConnectionAdvertised: selection.warmConnectionPing,
                httpFallbackAvailable: selection.httpFallbackAvailable !== false,
                fallbackUsed: false,
                fallbackReason: '',
                warmupRequests: 0,
                discardedColdAttempts: 0,
                discardedUnverifiableAttempts: 0,
                verifiedReusedSamples: 0,
                unobservableReuseSamples: 0,
                nextHopProtocols: [],
                webSocket: {
                    advertised: Boolean(selection.webSocketPingPath),
                    path: selection.webSocketPingPath || '',
                    protocol: selection.webSocketPingProtocol || '',
                    payloadBytes: selection.webSocketPingPayloadBytes || 0,
                    connections: 0,
                    warmups: 0,
                    successfulPings: 0,
                    timingResolutionLimitedMessages: 0,
                    disabled: false,
                    closeReason: ''
                }
            }
        };
    }

    function noteResponseVerification(kind, evidence) {
        if (!transportEvidence || !transportEvidence.responseVerifications) return;
        transportEvidence.responseVerifications[kind]++;
        const key = `last${kind[0].toUpperCase()}${kind.slice(1)}`;
        transportEvidence.responseVerifications[key] = evidence ? { ...evidence } : null;
    }

    function noteNextHopProtocol(protocol) {
        if (!transportEvidence || !protocol) return;
        const protocols = transportEvidence.latency.nextHopProtocols;
        if (!protocols.includes(protocol)) protocols.push(protocol);
    }

    function supportsStreamingResponseBodies() {
        return typeof Response !== 'undefined' &&
            Response.prototype &&
            'body' in Response.prototype &&
            typeof ReadableStream !== 'undefined';
    }

    // Chromium requires duplex:'half' for request streams; other browsers may
    // not expose the duplex getter at all. This feature test avoids attempting
    // a streaming request where fetch would buffer or reject it.
    function supportsStreamingRequestBodies() {
        // A stream constructor does not guarantee that Fetch can send a
        // stream over the negotiated HTTP version. Chromium rejects HTTP/1.
        if (typeof document !== 'undefined') {
            const endpoint = new URL(apiURL(measurementSelection.uploadPath), browserPageURL());
            if (endpoint.protocol === 'http:') return false;
            const entries = typeof performance.getEntriesByType === 'function' ? performance.getEntriesByType('resource') : [];
            let multiplexed = false;
            for (let index = entries.length - 1; index >= 0; index--) {
                const entry = entries[index];
                if (!entry.name || new URL(entry.name, browserPageURL()).origin !== endpoint.origin) continue;
                if (/^http\/1(?:\.|$)/i.test(entry.nextHopProtocol || '')) return false;
                if (/^(h2|h3)(?:$|-)/i.test(entry.nextHopProtocol || '')) { multiplexed = true; break; }
            }
            // If protocol evidence is hidden (for example by cross-origin
            // timing policy), use bounded XHR rather than risk a rejected stream.
            if (!multiplexed) return false;
        }
        if (requestStreamingSupport !== undefined) return requestStreamingSupport;
        if (typeof ReadableStream === 'undefined' || typeof Request === 'undefined') {
            requestStreamingSupport = false;
            return requestStreamingSupport;
        }
        try {
            let duplexAccessed = false;
            const stream = new ReadableStream({ start(controller) { controller.close(); } });
            const request = new Request('http://localhost/', {
                method: 'POST',
                body: stream,
                get duplex() {
                    duplexAccessed = true;
                    return 'half';
                }
            });
            requestStreamingSupport = duplexAccessed && !request.headers.has('Content-Type');
        } catch (_) {
            requestStreamingSupport = false;
        }
        return requestStreamingSupport;
    }

    function maxDownloadBytes() {
        if (supportsStreamingResponseBodies()) return serverMaxTransferBytes;
        return Math.min(serverMaxTransferBytes, WEB_DOWNLOAD_FALLBACK_MEMORY_LIMIT_BYTES);
    }

    function maxUploadBytes() {
        return Math.min(serverMaxTransferBytes, WEB_UPLOAD_FALLBACK_CHUNK_BYTES);
    }

    function maxUploadWindowChunkBytes() {
        return Math.min(
            serverMaxTransferBytes,
            supportsStreamingRequestBodies() ? MAX_WINDOW_CHUNK_BYTES : WEB_UPLOAD_FALLBACK_CHUNK_BYTES
        );
    }

    function requiredSuccessfulRuns(total) {
        return total <= 1 ? total : Math.ceil(total / 2);
    }

    async function consumeResponseBody(response, expectedBytes) {
        if (!Number.isSafeInteger(expectedBytes) || expectedBytes < 0) {
            throw new Error(`Invalid expected response size: ${expectedBytes}`);
        }

        if (!response.body || typeof response.body.getReader !== 'function') {
            if (expectedBytes > WEB_DOWNLOAD_FALLBACK_MEMORY_LIMIT_BYTES) {
                throw new Error(`Streaming response bodies are unavailable; refusing to buffer ${expectedBytes} bytes`);
            }
            return (await response.arrayBuffer()).byteLength;
        }

        const reader = response.body.getReader();
        let received = 0;
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            received += value.byteLength;
            if (received > expectedBytes) {
                await reader.cancel('response exceeded expected length');
                break;
            }
        }
        return received;
    }

    function createPayloadInspector(expectedPayload, expectedBytes) {
        if (expectedBytes <= 0 || (expectedPayload !== 'random' && expectedPayload !== 'zero')) return null;
        const sampleBudget = Math.min(expectedBytes, 16 * 1024);
        // Small responses fit inside the entire bounded sample budget, so
        // inspect all of them. Larger responses use four windows spread across
        // the body so a valid-looking prefix cannot hide a compressible or
        // corrupt tail.
        const windowBytes = expectedBytes <= sampleBudget
            ? sampleBudget
            : Math.min(4096, sampleBudget);
        const starts = expectedBytes <= sampleBudget
            ? [0]
            : [
                0,
                Math.floor((expectedBytes - windowBytes) / 3),
                Math.floor((expectedBytes - windowBytes) * 2 / 3),
                expectedBytes - windowBytes
            ];
        const intervals = [];
        for (const start of starts.sort((a, b) => a - b)) {
            const end = Math.min(expectedBytes, start + windowBytes);
            const previous = intervals[intervals.length - 1];
            if (previous && start <= previous.end) previous.end = Math.max(previous.end, end);
            else intervals.push({ start, end });
        }

        let sampledBytes = 0;
        let nonZeroBytes = 0;
        const observedValues = new Uint8Array(256);
        return {
            consume(chunk, absoluteOffset) {
                const chunkEnd = absoluteOffset + chunk.byteLength;
                for (const interval of intervals) {
                    const start = Math.max(interval.start, absoluteOffset);
                    const end = Math.min(interval.end, chunkEnd);
                    if (end <= start) continue;
                    const localStart = start - absoluteOffset;
                    const localEnd = end - absoluteOffset;
                    for (let i = localStart; i < localEnd; i++) {
                        const value = chunk[i];
                        sampledBytes++;
                        if (value !== 0) nonZeroBytes++;
                        observedValues[value] = 1;
                    }
                }
            },
            finish() {
                let distinctValues = 0;
                for (const seen of observedValues) distinctValues += seen;
                if (expectedPayload === 'zero' && nonZeroBytes !== 0) {
                    throw new Error(`zero-fill download contained ${nonZeroBytes} nonzero bytes in ${sampledBytes} sampled bytes`);
                }
                let verified = expectedPayload === 'zero' && nonZeroBytes === 0;
                let verification = expectedPayload === 'zero' ? 'distributed-zero-sample' : 'sample-too-small';
                if (expectedPayload === 'random' && sampledBytes >= 256) {
                    if (distinctValues < 64) {
                        throw new Error(`pseudorandom download exposed only ${distinctValues} distinct byte values across ${sampledBytes} sampled bytes`);
                    }
                    verified = true;
                    verification = 'distributed-byte-diversity';
                }
                return {
                    expectedPayload,
                    sampledBytes,
                    nonZeroBytes,
                    distinctValues,
                    verified,
                    verification
                };
            }
        };
    }

    async function consumeMeasuredResponseBody(response, expectedBytes, expectedPayload, noteBytes) {
        if (!Number.isSafeInteger(expectedBytes) || expectedBytes < 0) {
            throw new Error(`Invalid expected response size: ${expectedBytes}`);
        }
        const inspector = createPayloadInspector(expectedPayload, expectedBytes);
        let received = 0;
        let readChunks = 0;
        let minimumReadChunkBytes = 0;
        let maximumReadChunkBytes = 0;

        const consume = chunk => {
            const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
            if (inspector) inspector.consume(bytes, received);
            received += bytes.byteLength;
            noteBytes?.(bytes.byteLength);
            readChunks++;
            minimumReadChunkBytes = minimumReadChunkBytes === 0
                ? bytes.byteLength
                : Math.min(minimumReadChunkBytes, bytes.byteLength);
            maximumReadChunkBytes = Math.max(maximumReadChunkBytes, bytes.byteLength);
        };

        if (!response.body || typeof response.body.getReader !== 'function') {
            if (expectedBytes > WEB_DOWNLOAD_FALLBACK_MEMORY_LIMIT_BYTES) {
                throw new Error(`Streaming response bodies are unavailable; refusing to buffer ${expectedBytes} bytes`);
            }
            consume(new Uint8Array(await response.arrayBuffer()));
        } else {
            const reader = response.body.getReader();
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                consume(value);
                if (received > expectedBytes) {
                    await reader.cancel('response exceeded expected length');
                    break;
                }
            }
        }

        return {
            received,
            readChunks,
            minimumReadChunkBytes,
            maximumReadChunkBytes,
            payloadEvidence: inspector ? inspector.finish() : null
        };
    }

    async function readJSONBody(response, maxBytes) {
        if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
            throw new Error(`Invalid JSON response limit: ${maxBytes}`);
        }

        let bytes;
        if (!response.body || typeof response.body.getReader !== 'function') {
            const buffer = await response.arrayBuffer();
            if (buffer.byteLength > maxBytes) throw new Error(`JSON response exceeds ${maxBytes} bytes`);
            bytes = new Uint8Array(buffer);
        } else {
            const reader = response.body.getReader();
            const chunks = [];
            let received = 0;
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                received += value.byteLength;
                if (received > maxBytes) {
                    await reader.cancel('JSON response exceeded limit');
                    throw new Error(`JSON response exceeds ${maxBytes} bytes`);
                }
                chunks.push(value);
            }
            bytes = new Uint8Array(received);
            let offset = 0;
            for (const chunk of chunks) {
                bytes.set(chunk, offset);
                offset += chunk.byteLength;
            }
        }

        const text = new TextDecoder().decode(bytes);
        return JSON.parse(text);
    }

    function estimateSpeed(samples) {
        return percentile(samples, 50);
    }

    // State
    let abortController = null;
    let isRunning = false;
    let isPaused = false;
    let resumed;
    let releasePause;
    let timingFallbackCount = 0;
    let resourceTimingUsed = false;

    // Results storage
    let results = {
        meta: null,
        locations: [],
        throughputSamples: [],
        latencySamples: [],
        discardedLatencySamples: [],
        measurementErrors: [],
        packetLoss: null,
        httpTransport: null,
        startTime: null,
        endTime: null,
        // New enhanced fields
        lossPattern: null,
        dataChannelStats: null,
        bandwidthEstimate: null,
        networkQualityScore: null,
        testConfidence: null
    };

    const STAGE_KEYS = [
        'meta',
        'latency',
        'download',
        'upload',
        'loaded-latency',
        'packet-loss',
        'complete'
    ];
    const TERMINAL_STAGE_OUTCOMES = new Set(['succeeded', 'unavailable', 'failed']);

    // Event callbacks
    let callbacks = {
        onProgress: null,
        onStageChange: null,
        onMetaReceived: null,
        onDownloadProgress: null,
        onUploadProgress: null,
        onWindowProgress: null,
        onLatencyProgress: null,
        onPacketLossProgress: null,
        onComplete: null,
        onError: null,
        onTimingWarning: null
    };
    let stageOutcomes = Object.create(null);

    /**
     * Set event callbacks
     */
    function setCallbacks(cbs) {
        Object.assign(callbacks, cbs);
    }

    function emitStageChange(stage, outcome, detail = {}) {
        if (!STAGE_KEYS.includes(stage)) {
            throw new Error(`Unknown measurement stage: ${stage}`);
        }
        if (outcome !== 'pending' && outcome !== 'running' && !TERMINAL_STAGE_OUTCOMES.has(outcome)) {
            throw new Error(`Unknown measurement stage outcome: ${outcome}`);
        }
        const change = {
            stage,
            outcome,
            ...detail
        };
        stageOutcomes[stage] = change;
        if (callbacks.onStageChange) callbacks.onStageChange({ ...change });
        return change;
    }

    function resetStageOutcomes() {
        stageOutcomes = Object.create(null);
        for (const stage of STAGE_KEYS) emitStageChange(stage, 'pending');
    }

    function failRunningStages(error) {
        const reason = error?.message || String(error || 'Measurement failed');
        for (const stage of STAGE_KEYS) {
            if (stageOutcomes[stage]?.outcome === 'running') {
                emitStageChange(stage, 'failed', { reason });
            }
        }
        if (stageOutcomes.complete?.outcome === 'pending') {
            emitStageChange('complete', 'failed', { reason });
        }
    }

    /**
     * Fetch metadata from server
     */
    async function fetchMeta() {
        const response = await fetch(apiURL('/meta'), requestOptions({ cache: 'no-store', headers: authenticatedHeaders() }));
        if (!response.ok) throw new Error(`Failed to fetch metadata: HTTP ${response.status}`);
        const contentType = (response.headers.get('Content-Type') || '').toLowerCase();
        if (!contentType.startsWith('application/json')) {
            throw new Error(`Metadata returned unexpected content type: ${contentType || 'missing'}`);
        }
        return readJSONBody(response, MAX_META_BODY_BYTES);
    }

    /**
     * Fetch locations from server
     */
    async function fetchLocations() {
        const response = await fetch(apiURL('/locations'), requestOptions({ cache: 'no-store', headers: authenticatedHeaders() }));
        if (!response.ok) throw new Error(`Failed to fetch locations: HTTP ${response.status}`);
        const contentType = (response.headers.get('Content-Type') || '').toLowerCase();
        if (!contentType.startsWith('application/json')) {
            throw new Error(`Locations returned unexpected content type: ${contentType || 'missing'}`);
        }
        return readJSONBody(response, MAX_LOCATIONS_BODY_BYTES);
    }

    /**
     * Get Resource Timing entry for a URL (for precise timing)
     * Waits briefly for the entry to be recorded if not immediately available
     */
    async function getResourceTiming(url) {
        // Resource Timing API stores absolute URLs, so convert relative to absolute
        const absoluteUrl = new URL(url, browserPageURL()).href;

        const matching = entries => entries.find(entry =>
            entry.name === absoluteUrl && entry.responseStart > 0 && entry.responseEnd > 0);
        const entries = performance.getEntriesByName(absoluteUrl, 'resource');
        const current = entries[entries.length - 1];
        if (current?.responseStart > 0 && current.responseEnd > 0) return current;
        if (typeof PerformanceObserver === 'undefined') return null;

        // Fetch may settle just before timing is published. Subscribe first,
        // then check this URL again to close the race. Replaying the entire
        // resource buffer here would also copy every unrelated bulk request.
        const signal = abortController?.signal;
        if (signal?.aborted) return null;
        return new Promise(resolve => {
            const observer = new PerformanceObserver(list => {
                const entry = matching(list.getEntries());
                if (entry) finish(entry);
            });
            const finish = entry => {
                observer.disconnect();
                clearTimeout(timer);
                signal?.removeEventListener('abort', cancel);
                resolve(entry);
            };
            const cancel = () => finish(null);
            const timer = setTimeout(cancel, 50);
            signal?.addEventListener('abort', cancel);
            try {
                observer.observe({ entryTypes: ['resource'] });
                const entry = matching(performance.getEntriesByName(absoluteUrl, 'resource'));
                if (entry) finish(entry);
            } catch {
                cancel();
            }
        });
    }

    function createLoadActivity() {
        let active = 0;
        let gapGeneration = 0;
        let impreciseActive = 0;
        let impreciseGeneration = 0;
        const waiters = new Set();

        // A visible tab can still deliver a timer late. Let network events
        // wake due probes without adding a poll loop or changing the spacing.
        function progress(fresh = false) {
            if (!active || !waiters.size) return;
            const now = performance.now();
            for (const wake of waiters) wake(null, now, fresh);
        }

        return {
            progress,
            begin(accurate = true) {
                const token = { accurate, ended: false };
                active++;
                if (!accurate) {
                    impreciseActive++;
                    impreciseGeneration++;
                }
                progress(active === 1);
                return token;
            },
            end(token) {
                if (!token || token.ended) return;
                token.ended = true;
                if (active > 0) {
                    active--;
                    if (active === 0) gapGeneration++;
                }
                if (!token.accurate && impreciseActive > 0) impreciseActive--;
            },
            snapshot() {
                return { active, gapGeneration, impreciseActive, impreciseGeneration };
            },
            waitActive(timeoutMs = 2000, signal = abortController?.signal, preferStartAfter = null) {
                if (signal?.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
                if (active > 0 && preferStartAfter === null) return Promise.resolve();
                return new Promise((resolve, reject) => {
                    const due = performance.now() + timeoutMs;
                    const wake = (error, now = Infinity, fresh = false) => {
                        if (!error && preferStartAfter !== null && now < (fresh ? preferStartAfter : due)) return;
                        clearTimeout(timer);
                        signal?.removeEventListener('abort', abort);
                        waiters.delete(wake);
                        if (error) reject(error);
                        else resolve();
                    };
                    const abort = () => wake(new DOMException('Aborted', 'AbortError'));
                    const timer = setTimeout(() => {
                        if (preferStartAfter !== null) wake();
                        else wake(new Error('Timed out waiting for sustained load'));
                    }, timeoutMs);
                    signal?.addEventListener('abort', abort);
                    waiters.add(wake);
                });
            },
            stopWaiting() {
                for (const wake of waiters) wake(new Error('Sustained window ended'));
            }
        };
    }

    function createStreamingUploadBody(bytes, activity, timing) {
        const zeroChunk = new Uint8Array(64 * 1024);
        let remaining = bytes;
        let token = null;
        let ended = false;
        const finish = () => {
            if (ended) return;
            ended = true;
            if (activity) activity.end(token);
        };

        return {
            body: new ReadableStream({
                pull(controller) {
                    if (!token && activity) token = activity.begin(true);
                    if (remaining <= 0) {
                        controller.close();
                        return;
                    }
                    const count = Math.min(remaining, zeroChunk.byteLength);
                    controller.enqueue(count === zeroChunk.byteLength ? zeroChunk : zeroChunk.subarray(0, count));
                    remaining -= count;
                    if (remaining === 0 && timing) timing.streamQueuedMs = performance.now() - timing.start;
                    activity?.progress();
                    // Close on the next pull, after fetch has consumed the final
                    // queued chunk. The enclosing request keeps activity active
                    // until the verified receipt has been consumed.
                },
                cancel() { finish(); }
            }),
            duplex: 'half',
            finish,
            loadTracking: 'request-stream'
        };
    }

    function responseFromXHR(xhr) {
        const headers = new Headers();
        const raw = xhr.getAllResponseHeaders() || '';
        for (const line of raw.trim().split(/[\r\n]+/)) {
            if (!line) continue;
            const index = line.indexOf(':');
            if (index > 0) headers.append(line.slice(0, index).trim(), line.slice(index + 1).trim());
        }
        return new Response(xhr.response || new ArrayBuffer(0), {
            status: xhr.status,
            statusText: xhr.statusText,
            headers
        });
    }

    function uploadWithXHR(url, payload, activity, timing) {
        return new Promise((resolve, reject) => {
            const xhr = new XMLHttpRequest();
            let token = null;
            let finished = false;
            const finishActivity = () => {
                if (finished) return;
                finished = true;
                if (activity) activity.end(token);
            };

            xhr.open('POST', url, true);
            xhr.withCredentials = requestCredentialsMode() === 'include';
            xhr.responseType = 'arraybuffer';
            xhr.setRequestHeader('Content-Type', 'application/octet-stream');
            xhr.setRequestHeader('Content-Encoding', 'identity');
            xhr.setRequestHeader('Cache-Control', HTTPTransport.CACHE_CONTROL);
            xhr.setRequestHeader('Pragma', 'no-cache');
            const tokenValue = accessToken();
            if (tokenValue) xhr.setRequestHeader('Authorization', `Bearer ${tokenValue}`);
            xhr.upload.onloadstart = () => {
                if (!token && activity) token = activity.begin(true);
            };
            // Browser progress describes the sender only. Never add it to goodput.
            xhr.upload.onprogress = event => {
                activity?.progress();
                if (!timing || !Number.isSafeInteger(event.loaded)) return;
                const elapsedMs = performance.now() - timing.start;
                if (timing.xhrProgress.length < 48) timing.xhrProgress.push({ elapsedMs, bytes: event.loaded });
                else timing.truncated = true;
            };
            xhr.upload.onload = () => {
                if (timing) timing.xhrBodySentMs = performance.now() - timing.start;
            };
            xhr.onload = () => {
                finishActivity();
                try {
                    resolve(responseFromXHR(xhr));
                } catch (err) {
                    reject(err);
                }
            };
            xhr.onerror = () => {
                finishActivity();
                reject(new Error('Upload network error'));
            };
            xhr.onabort = () => {
                finishActivity();
                reject(new DOMException('Aborted', 'AbortError'));
            };
            xhr.ontimeout = () => {
                finishActivity();
                reject(new Error('Upload timed out'));
            };

            const signal = abortController?.signal;
            const abort = () => xhr.abort();
            if (signal) signal.addEventListener('abort', abort, { once: true });
            xhr.onloadend = () => {
                if (signal) signal.removeEventListener('abort', abort);
            };
            xhr.send(payload);
        });
    }

    /**
     * Run one exact, verified download request. When an activity tracker is
     * supplied, only response-body consumption is marked as active load.
     */
    async function runDownload(bytes, profile, runIndex, condition = null, activity = null) {
        if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > maxDownloadBytes()) {
            throw new Error(`Download size ${bytes} exceeds negotiated maximum ${maxDownloadBytes()}`);
        }

        const measId = `${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
        const path = HTTPTransport.buildDownloadPath(measurementSelection, bytes, {
            measId,
            profile,
            run: runIndex,
            during: condition
        });
        const url = apiURL(path);

        const manualStart = performance.now();
        const response = await fetch(url, requestOptions({
            cache: 'no-store',
            signal: abortController?.signal,
            headers: measurementHeaders({ Accept: 'application/octet-stream' })
        }));
        if (!response.ok) {
            const detail = (await response.text()).trim();
            throw new Error(`Download failed: HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
        }
        const contentType = (response.headers.get('Content-Type') || '').toLowerCase();
        if (!contentType.startsWith('application/octet-stream')) {
            throw new Error(`Download returned unexpected content type: ${contentType || 'missing'}`);
        }
        if (measurementSelection.legacyFallback) {
            const contentLength = response.headers.get('Content-Length');
            if (contentLength !== null && Number(contentLength) !== bytes) {
                throw new Error(`Download Content-Length ${contentLength}; expected ${bytes}`);
            }
        }
        const responseEvidence = HTTPTransport.verifyDownloadResponse(
            response,
            measurementSelection,
            bytes,
            bytes === 0 ? 'latency' : 'download'
        );
        noteResponseVerification(bytes === 0 ? 'latency' : 'download', responseEvidence);

        const responseStreaming = Boolean(response.body && typeof response.body.getReader === 'function');
        const token = activity?.begin(responseStreaming);
        let bodyEvidence;
        try {
            bodyEvidence = await consumeMeasuredResponseBody(
                response,
                bytes,
                measurementSelection.legacyFallback ? null : measurementSelection.downloadPayload,
                activity?.noteBytes
            );
        } finally {
            if (activity) activity.end(token);
        }
        const manualEnd = performance.now();
        const received = bodyEvidence.received;
        if (received !== bytes) throw new Error(`Download received ${received} bytes; expected ${bytes}`);

        let durationMs;
        let timingSource;
        if (activity || profile === 'warmup') {
            // Warmup isn't scored and needs no timing entry.
            // A window uses one aggregate wall clock; looking up Resource Timing
            // for every component request would insert an artificial idle gap
            // before the worker can start its next bounded transfer.
            durationMs = manualEnd - manualStart;
            timingSource = activity ? 'window-component' : 'warmup';
        } else {
            const timing = await getResourceTiming(url);
            if (timing && timing.responseStart > 0 && timing.responseEnd > 0) {
                const bodyTime = timing.responseEnd - timing.responseStart;
                if (bodyTime < 1 && timing.requestStart > 0) {
                    durationMs = timing.responseEnd - timing.requestStart;
                    timingSource = 'resource-timing-full';
                    resourceTimingUsed = true;
                } else if (bodyTime >= 1) {
                    durationMs = bodyTime;
                    timingSource = 'resource-timing';
                    resourceTimingUsed = true;
                }
            }
            if (!durationMs) {
                durationMs = manualEnd - manualStart;
                timingSource = 'manual';
                timingFallbackCount++;
                if (callbacks.onTimingWarning) callbacks.onTimingWarning('download', 'Resource Timing API unavailable');
            }
        }
        if (!Number.isFinite(durationMs) || durationMs <= 0) throw new Error(`Invalid download duration: ${durationMs}`);

        return {
            ts: Date.now(),
            direction: 'download',
            sizeBytes: received,
            durationMs,
            mbps: (received * 8) / (durationMs / 1000) / 1e6,
            profile,
            runIndex,
            timingSource,
            transportPayload: measurementSelection.downloadPayload,
            transportFraming: measurementSelection.downloadFraming,
            transportChunkBytes: measurementSelection.downloadChunkBytes,
            transportFlush: measurementSelection.downloadFlush,
            responseReadChunks: bodyEvidence.readChunks,
            minimumResponseReadChunkBytes: bodyEvidence.minimumReadChunkBytes,
            maximumResponseReadChunkBytes: bodyEvidence.maximumReadChunkBytes,
            payloadEvidence: bodyEvidence.payloadEvidence,
            responseVerification: responseEvidence
        };
    }

    function fixedUploadBody(bytes) {
        // XHR and fetch snapshot mutable buffers on each send. Reuse an
        // immutable body so neither the browser nor attached network observers
        // need to copy the payload for each request in a timed window.
        const payload = new Uint8Array(bytes);
        return typeof Blob === 'undefined' ? payload : new Blob([payload]);
    }

    /**
     * Run one exact, verified upload. Fixed-window callers pass a reusable
     * bounded payload or a request-stream factory; direct callers retain the
     * simple Uint8Array behavior used by the public measurement contract.
     */
    async function runUpload(bytes, profile, runIndex, condition = null, activity = null, bodySource = null) {
        if (uploadReceiptVersion < REQUIRED_UPLOAD_RECEIPT_VERSION) {
            throw new Error('Server does not support verified upload receipts');
        }
        const streaming = typeof bodySource === 'function';
        const maximum = streaming ? Math.min(serverMaxTransferBytes, MAX_WINDOW_CHUNK_BYTES) : maxUploadBytes();
        if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > maximum) {
            throw new Error(`Upload size ${bytes} exceeds browser maximum ${maximum}`);
        }

        const measId = `${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
        const path = HTTPTransport.buildUploadPath(measurementSelection, bytes, {
            uploadWindow: activity?.uploadWindow,
            uploadTiming: activity?.windowStart !== undefined ? 1 : undefined,
            measId,
            profile,
            run: runIndex,
            during: condition
        });
        const url = apiURL(path);

        const timing = activity?.windowStart !== undefined ? { start: performance.now() } : null;
        const descriptor = streaming ? bodySource(activity, timing) : null;
        const body = descriptor?.body || bodySource || new Uint8Array(bytes);
        const expectedFraming = descriptor ? 'chunked' : 'fixed';
        let token = null;

        try {
            let response;
            if (!descriptor && activity && typeof XMLHttpRequest !== 'undefined' && xhrCanHonorCredentials(url)) {
                if (timing) timing.xhrProgress = [];
                response = await uploadWithXHR(url, body, activity, timing);
            } else {
                if (activity && !descriptor) token = activity.begin(false);
                const options = {
                    method: 'POST',
                    body,
                    headers: measurementHeaders({ Accept: 'application/json' }, true),
                    cache: 'no-store',
                    signal: abortController?.signal
                };
                if (descriptor?.duplex) options.duplex = descriptor.duplex;
                response = await fetch(url, requestOptions(options));
            }

            if (!response.ok) {
                const detail = (await response.text()).trim();
                throw new Error(`Upload failed: HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
            }
            const contentType = (response.headers.get('Content-Type') || '').toLowerCase();
            if (!contentType.startsWith('application/json')) {
                throw new Error(`Upload returned unexpected content type: ${contentType || 'missing'}`);
            }
            const responseEvidence = HTTPTransport.verifyUploadResponse(
                response,
                measurementSelection,
                bytes,
                expectedFraming
            );
            noteResponseVerification('upload', responseEvidence);

            let receipt;
            try {
                receipt = await readJSONBody(response, MAX_UPLOAD_RECEIPT_BYTES);
            } catch (err) {
                throw new Error(`Invalid upload receipt: ${err.message}`);
            }
            if (!receipt || receipt.ok !== true) throw new Error('Server rejected upload');
            if (receipt.acceptedBytes !== bytes) {
                throw new Error(`Server accepted ${receipt.acceptedBytes} upload bytes; expected ${bytes}`);
            }
            const durationMs = Number(receipt.serverDurationNs) / 1e6;
            if (!Number.isFinite(durationMs) || durationMs <= 0) {
                throw new Error(`Invalid server upload duration: ${receipt.serverDurationNs}`);
            }
            if (!measurementSelection.legacyFallback && responseEvidence.durationNs !== Number(receipt.serverDurationNs)) {
                throw new Error(`Upload duration header ${responseEvidence.durationNs} does not match receipt ${receipt.serverDurationNs}`);
            }

            if (timing) {
                timing.durationMs = performance.now() - timing.start;
                timing.windowOffsetMs = timing.start - activity.windowStart;
                delete timing.start;
            }
            return {
                ts: Date.now(),
                direction: 'upload',
                ...(timing && { clientTiming: timing }),
                sizeBytes: receipt.acceptedBytes,
                durationMs,
                mbps: (receipt.acceptedBytes * 8) / (durationMs / 1000) / 1e6,
                profile,
                runIndex,
                timingSource: 'server-receipt',
                transportPayload: 'binary-zero',
                transportFraming: expectedFraming,
                transportContentEncoding: 'identity',
                receipt: { ...receipt },
                responseVerification: responseEvidence
            };
        } finally {
            if (descriptor?.finish) descriptor.finish();
            if (activity && !descriptor && token) activity.end(token);
        }
    }

    function connectionReuseEvidence(timing) {
        if (!timing) {
            return {
                connectionReused: null,
                connectionSetupMs: null,
                connectionReuseEvidence: 'resource-timing-unavailable',
                nextHopProtocol: ''
            };
        }
        const nextHopProtocol = typeof timing.nextHopProtocol === 'string' ? timing.nextHopProtocol : '';
        const connectStart = Number(timing.connectStart);
        const connectEnd = Number(timing.connectEnd);
        if (Number.isFinite(connectStart) && Number.isFinite(connectEnd) && connectStart > 0 && connectEnd >= connectStart) {
            const connectionSetupMs = connectEnd - connectStart;
            const connectionReused = connectionSetupMs <= 0.01;
            return {
                connectionReused,
                connectionSetupMs,
                connectionReuseEvidence: connectionReused
                    ? 'resource-timing-no-connection-setup'
                    : 'resource-timing-connection-setup-observed',
                nextHopProtocol
            };
        }
        return {
            connectionReused: null,
            connectionSetupMs: null,
            connectionReuseEvidence: 'resource-timing-connection-fields-unavailable',
            nextHopProtocol
        };
    }

    async function runLatencyAttempt(condition, seq, attempt = 0, activity) {
        const measId = `${Date.now()}-${Math.random().toString(36).slice(2, 11)}-${attempt}`;
        const request = HTTPTransport.buildLatencyRequest(measurementSelection, {
            measId,
            during: condition,
            seq
        });
        const url = apiURL(request.path);

        const before = activity?.snapshot();
        const startedAt = Date.now();
        const manualStart = performance.now();
        const response = await fetch(url, requestOptions({
            method: request.method,
            priority: 'high',
            cache: 'no-store',
            signal: abortController?.signal,
            headers: measurementHeaders({ Accept: 'application/octet-stream' })
        }));

        if (!response.ok) {
            const detail = (await response.text()).trim();
            throw new Error(`Latency probe failed: HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
        }
        const responseEvidence = measurementSelection.latencyUsesDownloadEndpoint
            ? HTTPTransport.verifyDownloadResponse(response, measurementSelection, 0, 'latency')
            : HTTPTransport.verifyDedicatedLatencyResponse(response, measurementSelection);
        noteResponseVerification('latency', responseEvidence);

        const received = await consumeResponseBody(response, 0);
        if (received !== 0) throw new Error(`Latency response contained ${received} bytes; expected 0`);
        const manualEnd = performance.now();
        const endedAt = Date.now();
        // The HTTP exchange is over. Publication of timing metadata can
        // happen after the load ends and must not extend the probe interval.
        const after = activity?.snapshot();

        // requestStart to responseStart excludes response-body transfer and is
        // the browser's closest available approximation of request/response RTT.
        const timing = await getResourceTiming(url);
        let rttMs;
        let timingSource;
        if (timing && timing.requestStart > 0 && timing.responseStart > 0) {
            rttMs = timing.responseStart - timing.requestStart;
            timingSource = 'resource-timing';
            resourceTimingUsed = true;
        } else if (timing && timing.fetchStart > 0 && timing.responseEnd > 0) {
            rttMs = timing.responseEnd - timing.fetchStart;
            timingSource = 'fetch-timing';
            resourceTimingUsed = true;
        } else {
            rttMs = manualEnd - manualStart;
            timingSource = 'manual';
            timingFallbackCount++;
            if (callbacks.onTimingWarning) {
                callbacks.onTimingWarning('latency', 'Resource Timing API unavailable');
            }
        }
        if (!Number.isFinite(rttMs) || rttMs <= 0) {
            throw new Error(`Invalid latency duration: ${rttMs}`);
        }

        const reuse = connectionReuseEvidence(timing);
        // requestStart-to-responseStart excludes DNS/TCP/TLS setup even when
        // browser privacy controls hide the connection fields. A manual or
        // fetchStart fallback does not, unless reuse itself was observed.
        const connectionSetupExcluded = timingSource === 'resource-timing' || reuse.connectionReused === true;
        noteNextHopProtocol(reuse.nextHopProtocol);
        return {
            ts: endedAt,
            startedAt,
            endedAt,
            rttMs,
            condition,
            loadOverlapped: false,
            ...(activity && { loadOverlapEvidence: { before, after } }),
            timingSource,
            connectionReused: reuse.connectionReused,
            connectionSetupMs: reuse.connectionSetupMs,
            connectionReuseEvidence: reuse.connectionReuseEvidence,
            connectionSetupExcluded,
            probeTransport: 'http',
            probeMethod: request.method,
            probePath: measurementSelection.latencyPath,
            nextHopProtocol: reuse.nextHopProtocol || undefined
        };
    }

    /**
     * Run a latency probe on the warmed browser connection pool. Resource
     * Timing cannot identify a socket, but it can prove that a sample incurred
     * connection setup. Such cold samples are discarded when the server
     * advertises warm-connection latency. When connection fields are hidden,
     * requestStart-to-responseStart remains usable because it excludes setup;
     * manual/fetchStart fallbacks are rejected rather than mislabeled as warm.
     */
    async function runLatencyProbe(condition, seq, activity) {
        let probeFallbackReason = '';
        if (websocketLatency && !websocketLatency.disabled()) {
            try {
                const sample = await websocketLatency.measure(condition, seq, abortController?.signal);
                if (transportEvidence) {
                    transportEvidence.latency.activeTransport = 'websocket';
                    transportEvidence.latency.probeTransport = 'websocket';
                    transportEvidence.latency.probeMethod = 'MESSAGE';
                    transportEvidence.latency.probePath = measurementSelection.webSocketPingPath;
                    transportEvidence.latency.verifiedReusedSamples++;
                }
                return sample;
            } catch (error) {
                if (error?.name === 'AbortError') throw error;
                probeFallbackReason = websocketLatency.fallbackReason() || error.message || String(error);
                updateWebSocketEvidence(websocketLatency);
            }
        } else if (websocketLatency) {
            probeFallbackReason = websocketLatency.fallbackReason();
            updateWebSocketEvidence(websocketLatency);
        }

        const attempts = measurementSelection.warmConnectionPing ? 3 : 1;
        let lastRejected = null;
        for (let attempt = 0; attempt < attempts; attempt++) {
            const sample = await runLatencyAttempt(condition, seq, attempt, activity);
            if (measurementSelection.warmConnectionPing && sample.connectionReused === false) {
                lastRejected = { sample, reason: 'cold' };
                results.discardedLatencySamples.push({ ...sample, discardReason: 'cold-connection' });
                if (transportEvidence) transportEvidence.latency.discardedColdAttempts++;
                continue;
            }
            if (measurementSelection.warmConnectionPing && sample.connectionReused === null && !sample.connectionSetupExcluded) {
                lastRejected = { sample, reason: 'unverifiable' };
                results.discardedLatencySamples.push({ ...sample, discardReason: 'unverifiable-connection-setup' });
                if (transportEvidence) transportEvidence.latency.discardedUnverifiableAttempts++;
                continue;
            }
            if (probeFallbackReason) sample.probeFallbackReason = probeFallbackReason;
            if (transportEvidence) {
                transportEvidence.latency.activeTransport = 'http';
                transportEvidence.latency.probeTransport = 'http';
                transportEvidence.latency.probeMethod = sample.probeMethod;
                transportEvidence.latency.probePath = sample.probePath;
                if (probeFallbackReason) {
                    transportEvidence.latency.fallbackUsed = true;
                    transportEvidence.latency.fallbackReason = probeFallbackReason;
                }
                if (sample.connectionReused === true) transportEvidence.latency.verifiedReusedSamples++;
                else if (sample.connectionReused === null) transportEvidence.latency.unobservableReuseSamples++;
            }
            return sample;
        }
        const rejected = lastRejected?.sample;
        const method = rejected?.probeMethod || measurementSelection.latencyMethod;
        const path = rejected?.probePath || measurementSelection.latencyPath;
        if (lastRejected?.reason === 'unverifiable') {
            throw new Error(`Server advertised warm connection latency but ${method} ${path} could not exclude connection setup after ${attempts} probes; expose Resource Timing with Timing-Allow-Origin`);
        }
        throw new Error(`Server advertised warm connection latency but ${method} ${path} incurred connection setup after ${attempts} probes`);
    }

    async function warmLatencyConnection(condition) {
        if (transportEvidence) transportEvidence.latency.warmupRequests++;
        if (websocketLatency && !websocketLatency.disabled()) {
            try {
                const sample = await websocketLatency.warm(abortController?.signal);
                if (transportEvidence) {
                    transportEvidence.latency.activeTransport = 'websocket';
                    transportEvidence.latency.lastWarmup = { ...sample };
                }
                return sample;
            } catch (error) {
                if (error?.name === 'AbortError') throw error;
                updateWebSocketEvidence(websocketLatency);
            }
        } else if (websocketLatency) {
            updateWebSocketEvidence(websocketLatency);
        }
        try {
            const sample = await runLatencyAttempt(condition, 'warmup', 0);
            if (transportEvidence) {
                transportEvidence.latency.lastWarmup = {
                    connectionReused: sample.connectionReused,
                    connectionSetupMs: sample.connectionSetupMs,
                    connectionReuseEvidence: sample.connectionReuseEvidence,
                    connectionSetupExcluded: sample.connectionSetupExcluded,
                    nextHopProtocol: sample.nextHopProtocol || ''
                };
            }
            return sample;
        } catch (err) {
            if (err?.name === 'AbortError') throw err;
            if (transportEvidence) transportEvidence.latency.lastWarmupError = err.message || String(err);
            console.warn(`Latency warmup failed for ${condition}:`, err);
            return null;
        }
    }

    /**
     * Run warmup transfers to prime the connection
     */
    async function runWarmup() {
        try {
            // The daemon counts an open echo socket as an active transfer.
            // Only HTTP fallback has the entire admission budget available.
            const reserved = websocketLatency && !websocketLatency.disabled() ? 1 : 0;
            const warmupConcurrency = Math.max(1, Math.min(6, serverMaxConcurrentTransfersPerClient - reserved));
            // Warm each connection without multiplying the unscored 100 kB
            // budget by the number of workers on a slow or asymmetric link.
            const bytes = Math.min(32768, Math.floor(ALL_DOWNLOAD_PROFILES['100kB'].bytes / warmupConcurrency));
            const downloadPromises = [];
            for (let i = 0; i < warmupConcurrency; i++) {
                downloadPromises.push(
                    runDownload(bytes, 'warmup', i)
                        .catch(() => {}) // Ignore individual failures
                );
            }
            await Promise.all(downloadPromises);

            const uploadPromises = [];
            const payload = fixedUploadBody(bytes);
            for (let i = 0; i < warmupConcurrency; i++) {
                uploadPromises.push(
                    runUpload(bytes, 'warmup', i, null, null, payload)
                        .catch(() => {})
                );
            }
            await Promise.all(uploadPromises);
        } catch (e) {
            // Warmup failures are non-fatal
            console.log('Warmup error (non-fatal):', e);
        }
    }

    /**
     * Quick bandwidth estimate for latency batching decision
     * Returns estimated Mbps or 0 on failure
     */
    async function quickBandwidthEstimate() {
        try {
            const bytes = 100 * 1000; // 100KB
            const sample = await runDownload(bytes, 'bw-check', 0);
            return Number.isFinite(sample.mbps) ? sample.mbps : 0;
        } catch {
            return 0;
        }
    }

    // Use one elapsed interval for a group of consecutive application echoes.
    // A coarse clock may not resolve a single exchange. Never assign the
    // group's average to individual probes or count it toward confidence.
    async function serialEchoes(first, end) {
        const samples = [];
        const start = performance.now();
        for (let i = first; i < end; i++) {
            if (isPaused || abortController?.signal.aborted) break;
            // If the link slows down, resume normal batching at the next probe.
            if (i > first && performance.now() - start >= 50) break;
            try {
                const sample = await runLatencyProbe('unloaded', i);
                samples.push(sample);
                if (sample.probeTransport !== 'websocket') break;
            } catch (err) {
                console.error(`Latency probe ${i} failed:`, err);
                samples.push(null);
                break;
            }
        }
        const durationMs = performance.now() - start;
        if (samples.length === end - first && samples.length >= 4 &&
            samples.every(sample => sample?.probeTransport === 'websocket') &&
            samples.some(sample => sample.timingResolutionLimited) &&
            Number.isFinite(durationMs) && durationMs > 0) {
            results.idleEchoTrain = { count: samples.length, durationMs, meanMs: durationMs / samples.length };
        }
        return samples;
    }

    /**
     * Run unloaded latency tests with adaptive batching
     * Uses hybrid of latency and bandwidth to decide batching strategy
     */
    async function runUnloadedLatency() {
        const samples = [];
        const totalProbes = CONFIG.latencyProbes;
        const initialProbes = 3; // Run first 3 sequentially to estimate
        const batchSize = Math.max(1, Math.min(5, serverMaxConcurrentTransfersPerClient)); // respect server admission ceiling

        // Thresholds for batching decision
        const lowLatencyMs = 50;      // Below this: always parallel (fast/local)
        const highLatencyMs = 100;    // Above this: check bandwidth
        const minBandwidthMbps = 2;   // Minimum bandwidth for parallel on high-latency (probes are tiny)

        // Run the initial probes sequentially to estimate connection quality.
        for (let i = 0; i < Math.min(initialProbes, totalProbes); i++) {
            if (abortController?.signal.aborted) break;
            while (isPaused) await resumed;

            try {
                const sample = await runLatencyProbe('unloaded', i);
                samples.push(sample);
                results.latencySamples.push(sample);

                if (callbacks.onLatencyProgress) {
                    callbacks.onLatencyProgress('unloaded', i + 1, totalProbes, sample);
                }
            } catch (err) {
                console.error(`Latency probe ${i} failed:`, err);
            }
        }

        if (samples.length === 0) {
            throw new Error('Unloaded latency test produced no valid samples');
        }
        if (samples.length >= totalProbes) {
            return samples;
        }

        // Calculate median RTT from initial probes
        const sortedRtts = samples.filter(s => Number.isFinite(s.rttMs) && !s.timingResolutionLimited).map(s => s.rttMs).sort((a, b) => a - b);
        const medianRtt = sortedRtts.length ? sortedRtts[Math.floor(sortedRtts.length / 2)] : 0;

        // Space fast probes back to back when a short echo can share a
        // clock tick. Keep progress rendering outside this timed interval.
        let probeIndex = initialProbes;
        const shortEcho = samples.some(sample => sample.timingResolutionLimited);
        const coarseClock = globalThis.crossOriginIsolated === false && medianRtt <= 2;
        if (totalProbes - probeIndex >= 4 && (shortEcho || coarseClock) &&
            samples.every(sample => sample.probeTransport === 'websocket')) {
            const group = await serialEchoes(probeIndex, totalProbes);
            for (const sample of group) {
                probeIndex++;
                if (!sample) continue;
                samples.push(sample);
                results.latencySamples.push(sample);
                callbacks.onLatencyProgress?.('unloaded', probeIndex, totalProbes, sample);
            }
            if (samples.length === totalProbes) return samples;
        }

        // Decide batching strategy based on latency and bandwidth
        let useParallel;
        if (medianRtt < lowLatencyMs) {
            // Low latency: definitely fast connection, use parallel
            useParallel = true;
            console.log(`Latency: median RTT ${medianRtt.toFixed(1)}ms (low), using parallel mode`);
        } else if (medianRtt >= highLatencyMs) {
            // High latency: check bandwidth to distinguish satellite from slow DSL
            const bandwidth = await quickBandwidthEstimate();
            useParallel = bandwidth >= minBandwidthMbps;
            console.log(`Latency: median RTT ${medianRtt.toFixed(1)}ms (high), bandwidth ~${bandwidth.toFixed(1)} Mbps, using ${useParallel ? 'parallel' : 'sequential'} mode`);
        } else {
            // Medium latency (50-100ms): typical internet, use parallel
            useParallel = true;
            console.log(`Latency: median RTT ${medianRtt.toFixed(1)}ms (medium), using parallel mode`);
        }

        if (useParallel) {
            // Fast connection: batch remaining probes
            while (probeIndex < totalProbes) {
                if (abortController?.signal.aborted) break;
                while (isPaused) await resumed;

                const batchEnd = Math.min(probeIndex + batchSize, totalProbes);
                const batchPromises = [];
                for (let i = probeIndex; i < batchEnd; i++) {
                    batchPromises.push(
                        runLatencyProbe('unloaded', i).catch(err => {
                            console.error(`Latency probe ${i} failed:`, err);
                            return null;
                        })
                    );
                }

                const batchResults = await Promise.all(batchPromises);

                // Process each sample and call callback for each valid one
                let validCount = 0;
                for (let i = 0; i < batchResults.length; i++) {
                    const sample = batchResults[i];
                    if (sample) {
                        samples.push(sample);
                        results.latencySamples.push(sample);
                        validCount++;

                        if (callbacks.onLatencyProgress) {
                            callbacks.onLatencyProgress('unloaded', probeIndex + i + 1, totalProbes, sample);
                        }
                    }
                }

                // If all probes failed, still report progress
                if (validCount === 0 && callbacks.onLatencyProgress) {
                    callbacks.onLatencyProgress('unloaded', batchEnd, totalProbes, { rttMs: 0, condition: 'unloaded', ts: Date.now() });
                }

                probeIndex = batchEnd;
            }
        } else {
            // Slow/high-latency connection: continue sequential
            for (let i = probeIndex; i < totalProbes; i++) {
                if (abortController?.signal.aborted) break;
                while (isPaused) await resumed;

                try {
                    const sample = await runLatencyProbe('unloaded', i);
                    samples.push(sample);
                    results.latencySamples.push(sample);

                    if (callbacks.onLatencyProgress) {
                        callbacks.onLatencyProgress('unloaded', i + 1, totalProbes, sample);
                    }
                } catch (err) {
                    console.error(`Latency probe ${i} failed:`, err);
                }
            }
        }

        if (samples.length < requiredSuccessfulRuns(totalProbes)) {
            throw new Error(`Unloaded latency test produced ${samples.length}/${totalProbes} valid samples`);
        }
        return samples;
    }

    function selectWindowPlan(estimatedMbps, maxBytes, direction = 'download', quick = false, idleP90Ms = 0) {
        if (!Number.isFinite(estimatedMbps) || estimatedMbps <= 0) estimatedMbps = 10;

        let concurrency = 1;
        if (estimatedMbps >= 10000) concurrency = 16;
        else if (estimatedMbps >= 2000) concurrency = 8;
        else if (estimatedMbps >= 500) concurrency = 4;
        else if (estimatedMbps >= 100) concurrency = 2;
        // Reserve one transfer slot for the loaded-latency probe that runs
        // concurrently with the sustained load.
        const maxLoadConcurrency = Math.max(1, serverMaxConcurrentTransfersPerClient - 1);
        // HTTP/1.1 browsers commonly cap an origin at six connections. Leave
        // one browser-side slot free as well, otherwise a latency request can
        // wait behind the throughput workers and report client-pool queueing as
        // network bufferbloat.
        const maxBrowserLoadConcurrency = Math.max(1, MAX_BROWSER_CONCURRENCY - 1);
        concurrency = Math.min(concurrency, maxBrowserLoadConcurrency, maxLoadConcurrency);

        const windowDurationMs = quick ? 1000 : WINDOW_DURATION_MS;
        const loadedProbeCount = quick ? 3 : CONFIG.loadedLatencyProbes;
        // With one flow, every new GET interrupts load. On a high-delay
        // path a 250 ms body can drain before the browser handles the echo.
        // Budget a probe train in one body, bounded to half a window.
        let targetMs = TARGET_REQUEST_DURATION_MS;
        if (direction === 'download' && concurrency === 1 && Number.isFinite(idleP90Ms)) {
            const trainMs = loadedProbeCount * idleP90Ms + (loadedProbeCount - 1) * LOADED_PROBE_SPACING_MS;
            targetMs = Math.max(targetMs, Math.min(trainMs, windowDurationMs / 2));
        }
        const target = estimatedMbps * 1e6 / 8 * (targetMs / 1000) / concurrency;
        let chunkBytes = Math.ceil(target / 65536) * 65536;
        chunkBytes = Math.max(MIN_WINDOW_CHUNK_BYTES, chunkBytes);
        const clientMaximum = direction === 'upload'
            ? maxUploadWindowChunkBytes()
            : Math.min(maxDownloadBytes(), MAX_WINDOW_CHUNK_BYTES);
        chunkBytes = Math.min(chunkBytes, clientMaximum);
        if (Number.isSafeInteger(maxBytes) && maxBytes > 0) chunkBytes = Math.min(chunkBytes, maxBytes);

        return {
            chunkBytes,
            concurrency,
            windowDurationMs,
            windows: quick ? 1 : WINDOW_COUNT,
            loadedWindow: quick ? 0 : LOADED_WINDOW_INDEX,
            loadedProbeCount,
            direction
        };
    }

    async function runBaselineProfiles(direction) {
        const profiles = direction === 'download' ? ALL_DOWNLOAD_PROFILES : ALL_UPLOAD_PROFILES;
        const totalRuns = Object.values(profiles).reduce((sum, profile) => sum + profile.runs, 0);
        let completed = 0;
        const samples = [];

        for (const [profileName, profile] of Object.entries(profiles)) {
            const payload = direction === 'upload' ? fixedUploadBody(profile.bytes) : null;
            let successful = 0;
            let lastError = null;
            for (let run = 0; run < profile.runs; run++) {
                if (abortController?.signal.aborted) break;
                while (isPaused) await resumed;
                try {
                    const sample = direction === 'download'
                        ? await runDownload(profile.bytes, profileName, run)
                        : await runUpload(profile.bytes, profileName, run, null, null, payload);
                    sample.sampleKind = 'baseline';
                    samples.push(sample);
                    results.throughputSamples.push(sample);
                    successful++;
                    completed++;
                    const callback = direction === 'download' ? callbacks.onDownloadProgress : callbacks.onUploadProgress;
                    if (callback) callback(profileName, run + 1, profile.runs, sample, completed, totalRuns, WINDOW_COUNT);
                } catch (err) {
                    lastError = err;
                    console.error(`${direction} ${profileName} run ${run} failed:`, err);
                    results.measurementErrors.push({ direction, profile: profileName, runIndex: run, reason: err.message || String(err) });
                }
            }
            if (successful < requiredSuccessfulRuns(profile.runs)) {
                throw new Error(`${direction} baseline ${profileName} produced ${successful}/${profile.runs} valid samples${lastError ? `: ${lastError.message}` : ''}`);
            }
        }
        return samples;
    }

    class LoadedLatencyError extends Error {
        constructor(condition, samples, count, lastError) {
            super(`${condition} loaded latency produced ${samples.length}/${count} continuously-overlapped probes${lastError ? `: ${lastError.message}` : ''}`);
            this.samples = samples;
        }
    }

    async function runLoadedLatencyProbes(
        condition,
        count,
        activity,
        probeFunction = runLatencyProbe,
        shouldStop = () => false,
        deadline = null
    ) {
        const samples = [];
        const maxAttempts = count * 5;
        let lastError = null;

        for (let attempt = 0; attempt < maxAttempts && samples.length < count; attempt++) {
            if (shouldStop()) break;
            try {
                await activity.waitActive();
                if (shouldStop()) break;
                const start = activity.snapshot();
                if (start.active <= 0) continue;

                const sample = await probeFunction(condition, attempt, activity);
                const before = sample.loadOverlapEvidence?.before ?? start;
                const after = sample.loadOverlapEvidence?.after ?? activity.snapshot();
                const overlapped = before.active > 0 && after.active > 0 &&
                    before.gapGeneration === after.gapGeneration;
                if (!overlapped) {
                    lastError = new Error('probe did not remain inside a continuous load interval');
                    results.discardedLatencySamples.push({ ...sample, discardReason: 'no-continuous-load-overlap', loadOverlapEvidence: { before, after } });
                    // Reserve a final share of the remaining window for the last RTT.
                    if (deadline !== null && attempt + 1 < maxAttempts) {
                        const delay = (deadline - performance.now()) / (maxAttempts - attempt);
                        if (delay > 0) {
                            // Prefer the beginning of the next body. Continuous
                            // traffic can still qualify when the delay expires.
                            await activity.waitActive(delay, abortController?.signal, performance.now() + delay / 2);
                        }
                    }
                    continue;
                }

                sample.loadOverlapped = true;
                sample.loadOverlapEvidence = { before, after };
                sample.loadTrackingAccurate = before.impreciseActive === 0 && after.impreciseActive === 0 &&
                    before.impreciseGeneration === after.impreciseGeneration;
                samples.push(sample);
                if (callbacks.onLatencyProgress) {
                    callbacks.onLatencyProgress(condition, samples.length, count, sample);
                }
                if (samples.length < count && attempt + 1 < maxAttempts && !shouldStop()) {
                    await activity.waitActive(LOADED_PROBE_SPACING_MS, abortController?.signal,
                        performance.now() + LOADED_PROBE_SPACING_MS);
                }
            } catch (err) {
                if (err?.name === 'AbortError') throw err;
                if (shouldStop()) break;
                lastError = err;
            }
        }

        if (samples.length < requiredSuccessfulRuns(count)) {
            throw new LoadedLatencyError(condition, samples, count, lastError);
        }
        return samples;
    }

    // The current counter already covers the whole open window. Fill up
    // to two seconds with the most recent completed windows, prorating
    // the oldest by duration. Never re-average overlapping previews.
    function liveMbps(previous, elapsedMs, bytes) {
        let ms = elapsedMs;
        let total = bytes;
        for (let i = previous.length - 1; i >= 0 && ms < 2000; i--) {
            const sample = previous[i];
            const take = Math.min(sample.durationMs, 2000 - ms);
            total += sample.sizeBytes * take / sample.durationMs;
            ms += take;
        }
        return ms >= 1000 ? total * 0.008 / ms : null;
    }

    // Each receipt snapshots all readers in this window. Concurrent responses
    // may arrive out of order. Do not add snapshots together or credit a
    // request a second time when its own receipt finally arrives.
    function uploadPreviewBytes(previous, verified, snapshot, plan) {
        if (plan.concurrency === 1) return verified;
        const ceiling = verified + (plan.concurrency - 1) * plan.chunkBytes;
        if (!Number.isSafeInteger(snapshot) || snapshot < plan.chunkBytes || snapshot > ceiling) return null;
        return Math.max(previous, verified, snapshot);
    }

    // Previews never enter the measurement ledger. Schedule a paint only
    // when bytes arrive, and coalesce the work from all concurrent flows.
    function windowPreview(direction, plan, index, start, render, previous) {
        let bytes = 0;
        let frame = null;
        let last = start;
        let received = start;
        return {
            add(count) {
                bytes += count;
                if (direction === 'upload') received = performance.now();
                if (frame !== null || performance.now() - last < 80) return;
                frame = requestAnimationFrame(() => {
                    frame = null;
                    last = performance.now();
                    // A delayed paint cannot extend a receiver snapshot.
                    const elapsed = (direction === 'upload' ? received : last) - start;
                    const fraction = Math.min(1, elapsed / plan.windowDurationMs);
                    render(direction, liveMbps(previous, elapsed, bytes), index + fraction, plan.windows);
                });
            },
            close() {
                if (frame !== null) cancelAnimationFrame(frame);
            }
        };
    }

    async function runThroughputWindow(direction, plan, windowIndex, withLoadedLatency, previous = []) {
        const activity = createLoadActivity();
        let stopRequested = false;
        let bytesTransferred = 0;
        let requestCount = 0;
        const transfers = [];
        const rejectedTransfers = [];
        let lastError = null;
        const profile = `window-${windowIndex + 1}`;

        let uploadBodySource = null;
        let previewBytes = 0;
        if (direction === 'upload') {
            // getRandomValues is available on HTTP as well as HTTPS.
            if (globalThis.crypto?.getRandomValues) {
                const id = globalThis.crypto.getRandomValues(new Uint8Array(16));
                activity.uploadWindow = Array.from(id, b => b.toString(16).padStart(2, '0')).join('');
            }
            uploadBodySource = supportsStreamingRequestBodies()
                ? (activityForRequest, timing) => createStreamingUploadBody(plan.chunkBytes, activityForRequest, timing)
                : fixedUploadBody(plan.chunkBytes);
        }

        let releaseWorkers;
        const startGate = new Promise(resolve => { releaseWorkers = resolve; });
        const workers = Array.from({ length: plan.concurrency }, (_, workerIndex) => (async () => {
            await startGate;
            let requestIndex = 0;
            while (!stopRequested && !abortController?.signal.aborted && performance.now() < deadline) {
                const runIndex = workerIndex * 1000000 + requestIndex++;
                try {
                    const sample = direction === 'download'
                        ? await runDownload(plan.chunkBytes, profile, runIndex, direction, activity)
                        : await runUpload(plan.chunkBytes, profile, runIndex, direction, activity, uploadBodySource);
                    bytesTransferred += sample.sizeBytes;
                    if (direction === 'upload') {
                        activity.progress();
                        // Older servers and failed requests have no reliable
                        // partial count. Keep the last complete window instead.
                        const next = uploadPreviewBytes(previewBytes, bytesTransferred, sample.receipt.windowReadBytes, plan);
                        if (!lastError && next !== null && next > previewBytes) {
                            preview?.add(next - previewBytes);
                            previewBytes = next;
                        }
                    }
                    transfers.push({ ...sample, workerIndex });
                    requestCount++;
                } catch (err) {
                    if (err?.name === 'AbortError') return;
                    lastError = err;
                    rejectedTransfers.push({ workerIndex, runIndex, reason: err.message || String(err) });
                    await sleep(10);
                }
            }
        })());

        if (withLoadedLatency) await warmLatencyConnection(direction);
        const windowStart = performance.now();
        activity.windowStart = windowStart;
        const deadline = windowStart + plan.windowDurationMs;
        const preview = callbacks.onWindowProgress && typeof requestAnimationFrame === 'function'
            ? windowPreview(direction, plan, windowIndex, windowStart, callbacks.onWindowProgress, previous)
            : null;
        activity.noteBytes = count => {
            activity.progress();
            preview?.add(count);
        };
        releaseWorkers();
        let probes = [];
        let probeError = null;
        const probePromise = withLoadedLatency
            ? runLoadedLatencyProbes(
                direction,
                plan.loadedProbeCount,
                activity,
                runLatencyProbe,
                () => stopRequested || performance.now() >= deadline,
                deadline
            )
                .then(value => { probes = value; })
                .catch(err => { probeError = err; })
            : Promise.resolve();

        // Each worker checks the admission deadline before issuing a request.
        // End the interval when the last worker drains, even if the browser
        // has delayed a timer or an independent latency callback.
        let windowEnd, ts;
        try {
            await Promise.all(workers);
            windowEnd = performance.now();
            ts = Date.now();
        } finally {
            stopRequested = true;
            activity.stopWaiting();
            preview?.close();
        }
        await probePromise;

        if (abortController?.signal.aborted) throw new DOMException('Aborted', 'AbortError');
        if (requestCount === 0 || bytesTransferred <= 0) {
            throw new Error(`${direction} window ${windowIndex + 1} completed no verified requests${lastError ? `: ${lastError.message}` : ''}`);
        }
        if (probeError) throw probeError;
        const durationMs = windowEnd - windowStart;
        if (!Number.isFinite(durationMs) || durationMs <= 0) {
            throw new Error(`${direction} window ${windowIndex + 1} has invalid duration ${durationMs}`);
        }

        return {
            sample: {
                ts,
                direction,
                sizeBytes: bytesTransferred,
                durationMs,
                mbps: (bytesTransferred * 8) / (durationMs / 1000) / 1e6,
                profile: 'window',
                runIndex: windowIndex,
                sampleKind: 'window',
                windowIndex,
                concurrency: plan.concurrency,
                chunkBytes: plan.chunkBytes,
                requestCount,
                timingSource: 'aggregate-wall-clock',
                transfers,
                rejectedTransfers
            },
            probes
        };
    }

    async function runSustainedWindows(direction, plan) {
        const windowSamples = [];
        const loadedSamples = [];
        for (let windowIndex = 0; windowIndex < plan.windows; windowIndex++) {
            // Pause between windows so each timed sample stays contiguous.
            while (isPaused) await resumed;
            if (abortController?.signal.aborted) throw new DOMException('Aborted', 'AbortError');
            const measurement = await runThroughputWindow(
                direction,
                plan,
                windowIndex,
                windowIndex === plan.loadedWindow,
                windowSamples
            );
            windowSamples.push(measurement.sample);
            loadedSamples.push(...measurement.probes);
            results.throughputSamples.push(measurement.sample);
            results.latencySamples.push(...measurement.probes);

            // Keep the same display history through the drain and across
            // pauses. Settle on the final p90 before the packet stage.
            if (callbacks.onWindowProgress) {
                const completed = windowIndex + 1;
                const rate = completed === plan.windows
                    ? percentile(throughputValues(windowSamples, direction), 90)
                    : liveMbps(windowSamples, 0, 0);
                callbacks.onWindowProgress(direction, rate, completed, plan.windows);
            }

            const callback = direction === 'download' ? callbacks.onDownloadProgress : callbacks.onUploadProgress;
            if (callback) callback(
                `window-${windowIndex + 1}`,
                1,
                1,
                measurement.sample,
                windowIndex + 1,
                plan.windows
            );
        }
        return { windowSamples, loadedSamples };
    }

    async function runDownloadTests() {
        const baseline = await runBaselineProfiles('download');
        const estimate = estimateSpeed(baseline.filter(sample => sample.profile === '1MB').map(sample => sample.mbps));
        const idle = prepareLatency(latencyValues(results.latencySamples, 'unloaded'), 2);
        const plan = selectWindowPlan(estimate, serverMaxTransferBytes, 'download', false, percentile(idle, 90));
        Object.assign(DOWNLOAD_PROFILES, ALL_DOWNLOAD_PROFILES, {
            window: { bytes: plan.chunkBytes, runs: plan.windows, concurrency: plan.concurrency }
        });
        console.log('Download fixed-window plan:', plan);
        return runSustainedWindows('download', plan);
    }

    async function runUploadTests() {
        const baseline = await runBaselineProfiles('upload');
        const estimate = estimateSpeed(baseline.filter(sample => sample.profile === '1MB').map(sample => sample.mbps));
        const plan = selectWindowPlan(estimate, serverMaxTransferBytes, 'upload');
        Object.assign(UPLOAD_PROFILES, ALL_UPLOAD_PROFILES, {
            window: { bytes: plan.chunkBytes, runs: plan.windows, concurrency: plan.concurrency }
        });
        console.log('Upload fixed-window plan:', plan);
        return runSustainedWindows('upload', plan);
    }

    function writeUint64(view, offset, value) {
        const normalized = Math.max(0, Math.floor(Number(value) || 0));
        const high = Math.floor(normalized / 0x100000000);
        const low = normalized % 0x100000000;
        view.setUint32(offset, high, false);
        view.setUint32(offset + 4, low, false);
    }

    function readUint64(view, offset) {
        return view.getUint32(offset, false) * 0x100000000 + view.getUint32(offset + 4, false);
    }

    // Padding repeats every 256 bytes. Since 31 * 223 = 1 mod 256,
    // sequence n shifts the same byte pattern forward by 223*n places.
    const paddingCycle = Uint8Array.from({ length: PACKET_FRAME_SIZE + 255 }, (_, i) => (31 * i) & 255);
    const paddingView = new DataView(paddingCycle.buffer);
    function paddingOffset(sequence) { return (sequence * 223) & 255; }

    function encodePacketFrame(sequence, sentAtUnixMilli, acknowledgement = false, recvAtUnixMilli = 0) {
        const frame = new Uint8Array(PACKET_FRAME_SIZE);
        frame.set(PACKET_FRAME_MAGIC, 0);
        frame[4] = PACKET_FRAME_VERSION;
        frame[5] = acknowledgement ? PACKET_FRAME_ACK : PACKET_FRAME_PROBE;
        const view = new DataView(frame.buffer);
        view.setUint16(6, PACKET_FRAME_HEADER_SIZE, false);
        view.setUint32(8, sequence >>> 0, false);
        writeUint64(view, 12, sentAtUnixMilli);
        writeUint64(view, 20, recvAtUnixMilli);
        view.setUint32(28, PACKET_FRAME_SIZE, false);
        const offset = paddingOffset(sequence);
        frame.set(paddingCycle.subarray(offset + PACKET_FRAME_HEADER_SIZE, offset + PACKET_FRAME_SIZE),
            PACKET_FRAME_HEADER_SIZE);
        return frame;
    }

    function decodePacketFrame(input) {
        let frame;
        if (input instanceof ArrayBuffer) frame = new Uint8Array(input);
        else if (ArrayBuffer.isView(input)) frame = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
        else throw new Error('Invalid packet-loss frame type');
        if (frame.byteLength !== PACKET_FRAME_SIZE) {
            throw new Error(`Invalid packet-loss frame size ${frame.byteLength}; want ${PACKET_FRAME_SIZE}`);
        }
        for (let index = 0; index < PACKET_FRAME_MAGIC.length; index++) {
            if (frame[index] !== PACKET_FRAME_MAGIC[index]) throw new Error('Invalid packet-loss frame magic');
        }
        if (frame[4] !== PACKET_FRAME_VERSION) {
            throw new Error(`Invalid packet-loss frame version ${frame[4]}`);
        }
        const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
        if (view.getUint16(6, false) !== PACKET_FRAME_HEADER_SIZE) throw new Error('Invalid packet-loss header size');
        if (view.getUint32(28, false) !== PACKET_FRAME_SIZE) throw new Error('Invalid declared packet-loss frame size');
        const sequence = view.getUint32(8, false);
        const offset = paddingOffset(sequence);
        for (let index = PACKET_FRAME_HEADER_SIZE; index < frame.byteLength; index += 4) {
            if (view.getUint32(index) !== paddingView.getUint32(offset + index)) {
                while (frame[index] === paddingCycle[offset + index]) index++;
                throw new Error(`Corrupt packet-loss padding at byte ${index}`);
            }
        }
        if (frame[5] !== PACKET_FRAME_PROBE && frame[5] !== PACKET_FRAME_ACK) {
            throw new Error(`Invalid packet-loss frame type ${frame[5]}`);
        }
        return {
            acknowledgement: frame[5] === PACKET_FRAME_ACK,
            sequence,
            sentAtUnixMilli: readUint64(view, 12),
            recvAtUnixMilli: readUint64(view, 20)
        };
    }

    function boundedCount(value, maximum) {
        const integer = Number.isFinite(value) ? Math.floor(value) : 0;
        return Math.max(0, Math.min(maximum, integer));
    }

    function calculateLossPercent(sent, received) {
        if (sent <= 0) return 0;
        return ((sent - boundedCount(received, sent)) / sent) * 100;
    }

    function validatePacketReport(report, probesSent, acknowledgementsReceived) {
        const counters = [
            ['forwardReceived', report.forwardReceived],
            ['acknowledgementsSent', report.acknowledgementsSent],
            ['ackSendFailures', report.ackSendFailures],
            ['ackBufferedBytes', report.ackBufferedBytes ?? 0],
            ['duplicateFrames', report.duplicateFrames],
            ['invalidFrames', report.invalidFrames]
        ];
        for (const [name, value] of counters) {
            if (!Number.isSafeInteger(value) || value < 0) {
                throw new Error(`Packet report ${name} is invalid: ${value}`);
            }
        }
        if (report.forwardReceived > probesSent) {
            throw new Error(`Packet report forwardReceived ${report.forwardReceived} exceeds probes sent ${probesSent}`);
        }
        if (report.acknowledgementsSent > report.forwardReceived) {
            throw new Error(`Packet report acknowledgementsSent ${report.acknowledgementsSent} exceeds forwardReceived ${report.forwardReceived}`);
        }
        if (report.ackSendFailures > report.forwardReceived ||
            report.acknowledgementsSent + report.ackSendFailures !== report.forwardReceived) {
            throw new Error('Packet report acknowledgement accounting is inconsistent');
        }
        if (!Number.isSafeInteger(acknowledgementsReceived) || acknowledgementsReceived < 0 ||
            acknowledgementsReceived > report.acknowledgementsSent) {
            throw new Error(`Client received ${acknowledgementsReceived} acknowledgements but daemon sent ${report.acknowledgementsSent}`);
        }
    }

    function unavailablePacketResult(reason, sent = 0, received = 0, testId = undefined) {
        return {
            sent,
            received,
            lossPercent: null,
            transactionLossPercent: null,
            forwardSent: sent,
            forwardReceived: 0,
            forwardLossPercent: null,
            acknowledgementsSent: 0,
            acknowledgementsReceived: received,
            reverseAcknowledgementLossPercent: null,
            frameSizeBytes: PACKET_FRAME_SIZE,
            duplicateFrames: 0,
            invalidFrames: 0,
            ackSendFailures: 0,
            rttStatsMs: { min: 0, median: 0, p90: 0 },
            jitterMs: 0,
            testId,
            unavailable: true,
            reason
        };
    }

    function turnTransport(url) {
        if (/^turns:/i.test(url)) return 'tls';
        return /[?&]transport=tcp(?:&|$)/i.test(url) ? 'tcp' : 'udp';
    }

    function relayFailure(ice, turnUrls) {
        const loopback = turnUrls.length && turnUrls.every(url =>
            /^turns?:(?:127(?:\.\d+){3}|localhost|\[::1\])(?:[:?]|$)/i.test(url));
        const error = ice.errorCodes.at(-1);
        if (error === 701) {
            const hint = loopback
                ? 'The server advertises a loopback address. Remote browsers need a reachable TURN IP.'
                : 'Check the advertised relay address and whether the TURN port is reachable.';
            return new Error(`TURN relay unreachable (ICE error 701). ${hint}`);
        }
        if (error) return new Error(`No TURN relay candidate gathered (ICE error ${error})`);
        if (ice.relayEvents) return new Error('The browser found a TURN relay but omitted it from the offer');
        if (ice.timedOut && ice.state === 'new') return new Error('The browser did not start ICE gathering before timeout');
        if (ice.timedOut) return new Error('No TURN relay candidate gathered before timeout');
        if (ice.transports.length === 1 && ice.transports[0] === 'udp') {
            return new Error('No TURN relay candidate gathered. Check whether the browser or proxy restricts WebRTC UDP');
        }
        return new Error('No TURN relay candidate gathered');
    }

    // Signaling sends one SDP, without trickle ICE. Never send an offer
    // without a relay. Keep only counts and codes, not addresses, raw SDP,
    // server URLs or credentials, in the packet evidence.
    async function gatherRelayOffer(pc, signal, turnUrls = [], ice = {}) {
        let timer, settle, abort, check;
        const start = performance.now();
        ice.transports = [...new Set(turnUrls.map(turnTransport))];
        ice.errorCodes = [];
        ice.relayEvents = 0;
        ice.timedOut = false;
        pc.onicecandidateerror = ({ errorCode }) => {
            if (Number.isInteger(errorCode) && !ice.errorCodes.includes(errorCode)) ice.errorCodes.push(errorCode);
        };
        pc.onicecandidate = event => {
            if (event.candidate?.type === 'relay') ice.relayEvents++;
            check?.();
        };
        pc.onicegatheringstatechange = () => check?.();
        try {
            await pc.setLocalDescription(await pc.createOffer());
            return await new Promise((resolve, reject) => {
                abort = () => reject(new DOMException('Aborted', 'AbortError'));
                if (signal?.aborted) return abort();
                signal?.addEventListener('abort', abort, { once: true });
                check = (deadline = false) => {
                    const offer = pc.localDescription;
                    ice.relayCandidates = (offer?.sdp || '').match(/^a=candidate:.*\btyp relay\b/gim)?.length || 0;
                    const complete = pc.iceGatheringState === 'complete';
                    if (ice.relayCandidates && (complete || deadline)) return resolve(offer);
                    if (deadline || (complete && !ice.relayEvents)) {
                        ice.state = pc.iceGatheringState;
                        ice.timedOut = deadline && !complete;
                        return reject(relayFailure(ice, turnUrls));
                    }
                    // Another interface may stall. Also allow a reported relay
                    // a short window to appear in the browser's local SDP.
                    if ((ice.relayCandidates || ice.relayEvents) && !settle) {
                        settle = setTimeout(() => check(true), 1000);
                    }
                };
                timer = setTimeout(() => check(true), 10000);
                check();
            });
        } finally {
            ice.state = pc.iceGatheringState;
            ice.durationMs = Math.round(performance.now() - start);
            clearTimeout(timer);
            clearTimeout(settle);
            signal?.removeEventListener('abort', abort);
            pc.onicecandidate = pc.onicegatheringstatechange = pc.onicecandidateerror = null;
        }
    }

    // Keep a working UDP path out of competition with TCP. Only a server
    // explicitly offering a fallback can receive a second gathering attempt.
    // No signaling or measurement frames have been sent at this point.
    async function gatherPacketRelay(credentials, signal, ice) {
        const servers = Array.isArray(credentials.servers) ? credentials.servers : [];
        const urls = servers.filter(url => typeof url === 'string' && /^turns?:/i.test(url));
        if (!urls.length) throw new Error('TURN server not configured');

        async function gather(urls, evidence) {
            if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
            const pc = new RTCPeerConnection({
                iceServers: [{ urls, username: credentials.username, credential: credentials.credential }],
                iceTransportPolicy: 'relay'
            });
            try {
                const dc = pc.createDataChannel('packet-loss', { ordered: false, maxRetransmits: 0 });
                dc.binaryType = 'arraybuffer';
                const offer = await gatherRelayOffer(pc, signal, urls, evidence);
                return { pc, dc, offer };
            } catch (error) {
                pc.close();
                throw error;
            }
        }

        try {
            return await gather(urls, ice);
        } catch (error) {
            const tcp = [credentials.tcpFallback].flat().filter(u => typeof u === 'string' &&
                /^turns?:/i.test(u) && turnTransport(u) !== 'udp');
            if (error.name === 'AbortError' || ice.state === 'new' || ice.relayCandidates !== 0 || ice.relayEvents ||
                ice.transports.some(transport => transport !== 'udp') ||
                ice.errorCodes.some(code => code !== 701) ||
                !tcp.length) throw error;
            ice.tcpFallback = {};
            return gather(tcp, ice.tcpFallback);
        }
    }

    // Start the channel deadline only after applying the answer. Test the
    // current states as well, since a local channel may already be open.
    async function waitForPacketChannel(pc, dc, signal, timeout = 15000) {
        let timer, abort;
        try {
            await new Promise((resolve, reject) => {
                abort = () => reject(new DOMException('Aborted', 'AbortError'));
                if (signal?.aborted) return abort();
                signal?.addEventListener('abort', abort, { once: true });
                timer = setTimeout(() => reject(new Error('WebRTC data channel timed out')), timeout);
                dc.onerror = () => reject(new Error('Data channel error'));
                dc.onclose = () => reject(new Error('Data channel closed'));
                dc.onopen = resolve;
                pc.oniceconnectionstatechange = () => {
                    if (['failed', 'closed'].includes(pc.iceConnectionState)) {
                        reject(new Error(`ICE connection ${pc.iceConnectionState}`));
                    }
                };
                pc.oniceconnectionstatechange();
                if (dc.readyState === 'open') resolve();
                if (['closed', 'closing'].includes(dc.readyState)) dc.onclose();
            });
        } finally {
            clearTimeout(timer);
            signal?.removeEventListener('abort', abort);
            dc.onopen = dc.onclose = dc.onerror = pc.oniceconnectionstatechange = null;
        }
    }

    async function gatherDirect(signal, evidence) {
        const start = performance.now();
        const pc = new RTCPeerConnection({ iceServers: [], iceTransportPolicy: 'all' });
        const negotiated = results.meta?.packetLossNegotiated === true;
        let timer, abort;
        try {
            const options = { ordered: false, maxRetransmits: 0 };
            if (negotiated) Object.assign(options, { negotiated: true, id: 0 });
            const dc = pc.createDataChannel('packet-loss', options);
            dc.binaryType = 'arraybuffer';
            await pc.setLocalDescription(await pc.createOffer());
            const offer = await new Promise((resolve, reject) => {
                abort = () => reject(new DOMException('Aborted', 'AbortError'));
                if (signal?.aborted) return abort();
                signal?.addEventListener('abort', abort, { once: true });
                const check = (deadline = false) => {
                    const current = pc.localDescription;
                    evidence.candidates = (current?.sdp || '').match(/^a=candidate:\S+ \d+ udp .* typ host\b/gim)?.length || 0;
                    if (pc.iceGatheringState !== 'complete' && !deadline) return;
                    if (evidence.candidates) resolve(current);
                    else reject(new Error('No direct UDP candidate'));
                };
                pc.onicecandidate = pc.onicegatheringstatechange = () => check();
                timer = setTimeout(() => check(true), 1500);
                check();
            });
            return { pc, dc, offer, negotiated };
        } catch (e) {
            pc.close();
            throw e;
        } finally {
            clearTimeout(timer);
            signal?.removeEventListener('abort', abort);
            pc.onicecandidate = pc.onicegatheringstatechange = null;
            evidence.durationMs = Math.round(performance.now() - start);
        }
    }

    async function cancelPacketTest(testId) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 1000);
        try {
            await fetch(apiURL('/api/packet-test/cancel'), requestOptions({
                method: 'POST', headers: authenticatedHeaders({ 'Content-Type': 'application/json' }),
                body: JSON.stringify({ testId }), signal: controller.signal
            }));
        } catch (_) { /* Older servers expire abandoned sessions. */ }
        finally { clearTimeout(timer); }
    }

    async function connectPacketPath({ pc, dc, offer, negotiated = false }, signal, path) {
        let testId;
        try {
            const offerResponse = await fetch(apiURL('/api/packet-test/offer'), requestOptions({
                method: 'POST',
                headers: authenticatedHeaders({ 'Content-Type': 'application/json' }),
                cache: 'no-store',
                signal,
                body: JSON.stringify({
                    sdp: offer.sdp,
                    type: offer.type,
                    testProfile: 'loss-exact-v1',
                    negotiated: negotiated || undefined
                })
            }));
            if (!offerResponse.ok) throw new Error(`Packet test offer failed: HTTP ${offerResponse.status}`);
            const offerType = (offerResponse.headers.get('Content-Type') || '').toLowerCase();
            if (!offerType.startsWith('application/json')) throw new Error('Packet test offer returned non-JSON data');
            const answer = await readJSONBody(offerResponse, MAX_SIGNALING_BODY_BYTES);
            testId = answer.testId;
            if (!testId || !answer.sdp || answer.type !== 'answer') throw new Error('Packet test offer returned an invalid answer');
            if ((answer.negotiated === true) !== negotiated) {
                throw new Error('Server did not confirm packet channel mode');
            }
            await pc.setRemoteDescription({ sdp: answer.sdp, type: answer.type });
            await waitForPacketChannel(pc, dc, signal, path === 'direct-udp' ? 3000 : 6000);
            return { pc, dc, testId, name: path };
        } catch (error) {
            pc.close();
            if (testId) await cancelPacketTest(testId);
            // HTTP admission or signaling errors apply to every path.
            if (!testId) error.signaling = true;
            throw error;
        }
    }

    // Gather relay candidates only when direct connectivity actually fails.
    // Nothing after the first application probe may restart a measurement.
    async function openPacketPath(ice, signal) {
        if (typeof RTCPeerConnection === 'undefined') throw new Error('WebRTC unavailable');
        const start = performance.now();
        try {
            const direct = await gatherDirect(signal, ice.direct);
            return await connectPacketPath(direct, signal, 'direct-udp');
        } catch (error) {
            if (error.name === 'AbortError' || signal?.aborted || error.signaling) throw error;
            ice.direct.reason = error.message;
            if (results.meta?.turnRelayConfigured === false)
                throw new Error(`Direct UDP failed (${error.message}). No TURN fallback configured.`);
        } finally {
            ice.direct.elapsedMs = Math.round(performance.now() - start);
        }
        const credResponse = await fetch(apiURL('/api/turn/credentials'), requestOptions({
            cache: 'no-store',
            headers: authenticatedHeaders(),
            signal
        }));
        if (credResponse.status === 503) throw new Error('TURN is unavailable on this server (HTTP 503)');
        if (!credResponse.ok) throw new Error(`TURN credentials failed: HTTP ${credResponse.status}`);
        const credType = (credResponse.headers.get('Content-Type') || '').toLowerCase();
        if (!credType.startsWith('application/json')) throw new Error('TURN credentials returned non-JSON data');
        const turnCreds = await readJSONBody(credResponse, MAX_TURN_CREDENTIAL_BYTES);
        // An external server can list both transports in servers. Never
        // race a TCP allocation against UDP or score a mixed pool as UDP.
        const urls = Array.isArray(turnCreds.servers)
            ? turnCreds.servers.filter(u => typeof u === 'string' && /^turns?:/i.test(u)) : [];
        const udp = urls.filter(u => turnTransport(u) === 'udp');
        const reliable = urls.filter(u => turnTransport(u) !== 'udp');
        const tcp = turnCreds.tcpFallback;
        if (typeof tcp === 'string' && /^turns?:/i.test(tcp) && turnTransport(tcp) !== 'udp') reliable.push(tcp);
        if (!udp.length && reliable.length) {
            const attempt = await gatherPacketRelay({ ...turnCreds, servers: reliable, tcpFallback: null }, signal, ice);
            return connectPacketPath(attempt, signal, 'turn-tcp');
        }
        const relay = await gatherPacketRelay({ ...turnCreds, servers: udp, tcpFallback: reliable }, signal, ice);
        try {
            return await connectPacketPath(relay, signal, ice.tcpFallback ? 'turn-tcp' : 'turn-udp');
        } catch (error) {
            if (error.name === 'AbortError' || signal?.aborted || error.signaling || ice.tcpFallback ||
                !reliable.length) throw error;
            ice.reason = error.message;
            ice.tcpFallback = {};
            const fallback = await gatherPacketRelay({ ...turnCreds, servers: reliable, tcpFallback: null }, signal, ice.tcpFallback);
            return connectPacketPath(fallback, signal, 'turn-tcp');
        }
    }

    // Schedule against monotonic deadlines. A delayed timer must not add
    // its lateness to every remaining slot. ACK events can run a due slot
    // before the timer, with a single timer as the independent wake-up.
    function sendPacketTrain(dc, state, count, submit, signal) {
        const interval = CONFIG.packetLossInterval;
        const queueHeadroom = 320;
        const feedbackLifetime = 1000;
        const maxBatch = 4;
        const highWater = 48 * PACKET_FRAME_SIZE;
        const bufferLimit = 64 * PACKET_FRAME_SIZE;
        return new Promise((resolve, reject) => {
            let timer, timerAt = Infinity;
            let next = performance.now();
            let sent = 0, waiting = false, drainBy = null;
            function finish(error) {
                clearTimeout(timer);
                state.notify = dc.onbufferedamountlow = dc.onclose = dc.onerror = null;
                dc.bufferedAmountLowThreshold = 0;
                signal?.removeEventListener('abort', abort);
                if (error) reject(error);
                else resolve();
            }
            function abort() { finish(new DOMException('Aborted', 'AbortError')); }
            function schedule(due, now) {
                if (timerAt <= due) return;
                clearTimeout(timer);
                timerAt = due;
                timer = setTimeout(() => {
                    timerAt = Infinity;
                    pump();
                }, Math.max(0, Math.ceil(due - now)));
            }
            function pump(advanced = false) {
                try {
                    for (let batch = 0; sent < count; batch++) {
                        if (signal?.aborted) return abort();
                        if (dc.readyState !== 'open') throw new Error('Packet channel closed during measurement');
                        const now = performance.now();
                        if (now < next) return schedule(next, now);
                        // Chrome can deliver validated replies before it posts
                        // the corresponding bufferedamountlow event. While
                        // blocked, a new high sequence can release one due
                        // send. Keep one frame free below the hard stop.
                        const buffered = dc.bufferedAmount;
                        const credit = advanced && batch === 0 && drainBy !== null && now < drainBy &&
                            buffered < bufferLimit - PACKET_FRAME_SIZE;
                        if (buffered >= highWater && !credit) {
                            if (buffered >= bufferLimit || (drainBy !== null && now >= drainBy)) {
                                state.backlog = true;
                                throw new Error('Packet sender backlog did not drain');
                            }
                            if (drainBy === null) {
                                drainBy = now + CONFIG.packetLossExtraWait;
                                state.pacing.bufferWaits++;
                            }
                            return schedule(drainBy, now);
                        }
                        if (drainBy !== null) {
                            drainBy = null;
                            next = now;
                        }
                        // Require increased RTT and excess lead together.
                        // Loss or a high steady RTT alone cannot stall sends.
                        const threshold = state.baseline + queueHeadroom;
                        if (state.latest >= threshold && (sent - state.through) * interval >= threshold) {
                            const due = state.advanced + feedbackLifetime;
                            if (now < due) {
                                if (!waiting) state.pacing.windowWaits++;
                                waiting = true;
                                return schedule(due, now);
                            }
                        }
                        if (waiting) next = now;
                        waiting = false;
                        // Discard excess catch-up debt after a long pause.
                        if (batch === maxBatch) {
                            next = now + interval;
                            return schedule(next, now);
                        }
                        if (sent) {
                            const gap = Math.round(now - state.sendTimes.get(sent - 1));
                            state.pacing.maxSendGapMs = Math.max(state.pacing.maxSendGapMs, gap);
                            state.pacing.sendDurationMs = Math.round(now - state.sendTimes.get(0));
                        }
                        submit(sent, now);
                        sent++;
                        next += interval;
                    }
                    finish();
                } catch (error) {
                    finish(error);
                }
            }
            dc.bufferedAmountLowThreshold = highWater - 1;
            state.notify = pump;
            dc.onbufferedamountlow = () => pump();
            dc.onclose = dc.onerror = () => finish(new Error('Packet channel closed during measurement'));
            signal?.addEventListener('abort', abort, { once: true });
            pump();
        });
    }

    // A data channel send only submits to SCTP. Finish on the last
    // unique echo, or wait for quiet after progress with an absolute cap.
    function waitForPacketReplies(dc, state, tcp, signal) {
        return new Promise((resolve, reject) => {
            let idle, hard;
            function finish(outcome) {
                clearTimeout(idle);
                clearTimeout(hard);
                state.notify = dc.onbufferedamountlow = dc.onclose = dc.onerror = null;
                signal?.removeEventListener('abort', abort);
                if (outcome === 'aborted') reject(new DOMException('Aborted', 'AbortError'));
                else resolve(outcome);
            }
            function abort() { finish('aborted'); }
            function progress() {
                if (state.complete()) return finish('acknowledged');
                if (dc.readyState !== 'open') return finish('interrupted');
                if (!tcp) {
                    clearTimeout(idle);
                    idle = setTimeout(() => finish('quiet'), CONFIG.packetLossExtraWait);
                }
            }
            if (signal?.aborted) return abort();
            signal?.addEventListener('abort', abort, { once: true });
            hard = setTimeout(() => finish('deadline'), tcp ? 1500 : 2 * CONFIG.packetLossExtraWait);
            dc.onclose = dc.onerror = () => finish('interrupted');
            state.notify = dc.onbufferedamountlow = progress;
            progress();
        });
    }

    /**
     * Run an exact 1,200-byte WebRTC packet test and reconcile client ACKs with
     * the daemon's authoritative forward-path counters before accepting it.
     */
    async function runPacketLossTest() {
        let pc = null;
        let dc = null;
        let actualSent = 0;
        let acknowledgementCount = 0;
        const acknowledgements = new Map();
        const pacing = { windowWaits: 0, bufferWaits: 0, sendDurationMs: 0, maxSendGapMs: 0 };
        const sendTimes = new Map();
        const state = {
            sendTimes, pacing, through: 0, advanced: 0, baseline: Infinity, latest: 0,
            complete: () => acknowledgements.size === actualSent
        };
        let sendFailures = 0;
        let completion = 'interrupted';
        results.lossPattern = null;
        let testId, ice, path;
        let reported = false;

        try {
            if (measurementProtocolVersion < REQUIRED_MEASUREMENT_PROTOCOL_VERSION ||
                packetLossFrameVersion < REQUIRED_PACKET_LOSS_FRAME_VERSION) {
                const result = unavailablePacketResult(
                    `Server packet-loss protocol is too old (measurement ${measurementProtocolVersion}, frame ${packetLossFrameVersion})`
                );
                results.packetLoss = result;
                return result;
            }

            ice = { direct: {} };
            path = await openPacketPath(ice, abortController?.signal);
            ({ pc, dc, testId } = path);

            const tcp = path.name === 'turn-tcp';
            const count = tcp ? 8 : CONFIG.packetLossPackets;
            const rttSamples = [];
            dc.onmessage = event => {
                try {
                    const frame = decodePacketFrame(event.data);
                    if (!frame.acknowledgement || !sendTimes.has(frame.sequence) || acknowledgements.has(frame.sequence)) return;
                    acknowledgements.set(frame.sequence, frame);
                    const rtt = performance.now() - sendTimes.get(frame.sequence);
                    if (Number.isFinite(rtt) && rtt > 0 && rtt < 30000) rttSamples.push(rtt);
                    const advanced = frame.sequence >= state.through;
                    if (advanced) {
                        state.through = frame.sequence + 1;
                        state.advanced = performance.now();
                        state.baseline = Math.min(state.baseline, rtt);
                        state.latest = rtt;
                    }
                    state.notify?.(advanced);
                } catch (err) {
                    console.warn('Ignoring invalid packet-loss acknowledgement:', err.message);
                }
            };

            await sendPacketTrain(dc, state, count, (sequence, sentAt) => {
                try {
                    dc.send(encodePacketFrame(sequence, Date.now(), false, 0));
                } catch (error) {
                    sendFailures++;
                    completion = 'send-failed';
                    throw error;
                }
                sendTimes.set(sequence, sentAt);
                actualSent++;
                callbacks.onPacketLossProgress?.(actualSent, count, acknowledgements.size);
            }, abortController?.signal);
            if (!actualSent) throw new Error('No exact-size packet probes were submitted');
            completion = await waitForPacketReplies(dc, state, tcp, abortController?.signal);
            if (completion === 'interrupted') throw new Error('Packet channel closed while awaiting replies');
            dc.onmessage = null;
            acknowledgementCount = acknowledgements.size;
            const bufferedBytes = dc.bufferedAmount ?? 0;
            if (acknowledgementCount < actualSent && bufferedBytes) completion = 'backlog';
            const transactionLoss = calculateLossPercent(actualSent, acknowledgementCount);
            const cleanedRTT = cleanMeasurements(rttSamples);
            const rttStats = {
                min: percentile(cleanedRTT, 0),
                median: percentile(cleanedRTT, 50),
                p90: percentile(cleanedRTT, 90)
            };
            const jitterMs = jitter(cleanedRTT);

            results.dataChannelStats = await collectDataChannelStats(pc);
            // The relay candidate itself can say "udp" even when the hop
            // between the browser and TURN uses a reliable byte stream.
            const relayProtocol = results.dataChannelStats?.relayProtocol;
            const direct = path.name === 'direct-udp';
            const stats = results.dataChannelStats;
            if (!stats?.localCandidateType || stats.remoteCandidateType === 'relay' ||
                (stats.localCandidateType === 'relay') === direct || stats.protocol !== 'udp') {
                throw new Error('Could not verify selected WebRTC UDP path');
            }
            const reliable = !direct && (path.name === 'turn-tcp' || relayProtocol === 'tcp' ||
                relayProtocol === 'tls' || !ice.transports.every(t => t === 'udp'));

            const reportResponse = await fetch(apiURL('/api/packet-test/report'), requestOptions({
                method: 'POST',
                headers: authenticatedHeaders({ 'Content-Type': 'application/json' }),
                cache: 'no-store',
                signal: abortController?.signal,
                body: JSON.stringify({
                    testId,
                    sent: actualSent,
                    received: acknowledgementCount,
                    transportProtocol: reliable ? 'turn-tcp' : path.name,
                    lossPercent: reliable ? null : transactionLoss,
                    rttMinMs: rttStats.min,
                    rttMedianMs: rttStats.median,
                    rttP90Ms: rttStats.p90,
                    jitterMs
                })
            }));
            if (!reportResponse.ok) throw new Error(`Packet report failed: HTTP ${reportResponse.status}`);
            const reportType = (reportResponse.headers.get('Content-Type') || '').toLowerCase();
            if (!reportType.startsWith('application/json')) throw new Error('Packet report returned non-JSON data');
            const report = await readJSONBody(reportResponse, MAX_PACKET_REPORT_BYTES);
            if (!report.ok || report.protocolVersion < REQUIRED_MEASUREMENT_PROTOCOL_VERSION ||
                report.frameSizeBytes !== PACKET_FRAME_SIZE) {
                throw new Error('Packet report did not satisfy the exact-frame protocol');
            }
            validatePacketReport(report, actualSent, acknowledgementCount);
            reported = true;

            const forwardReceived = report.forwardReceived;
            const acknowledgementsSent = report.acknowledgementsSent;
            const acknowledgementsReceived = acknowledgementCount;
            const forwardLoss = calculateLossPercent(actualSent, forwardReceived);
            const reverseLoss = acknowledgementsSent > 0
                ? calculateLossPercent(acknowledgementsSent, acknowledgementsReceived)
                : null;

            const result = {
                path: reliable ? 'turn-tcp' : path.name,
                deliveryTransport: reliable ? 'tcp' : 'udp',
                fallbackReason: ice.direct.reason,
                submitted: actualSent,
                pacing,
                sendFailures,
                bufferedBytes,
                ackBufferedBytes: report.ackBufferedBytes ?? 0,
                completion,
                sent: actualSent,
                received: acknowledgementCount,
                lossPercent: transactionLoss,
                transactionLossPercent: transactionLoss,
                ice,
                forwardSent: actualSent,
                forwardReceived,
                forwardLossPercent: forwardLoss,
                acknowledgementsSent,
                acknowledgementsReceived,
                reverseAcknowledgementLossPercent: reverseLoss,
                frameSizeBytes: report.frameSizeBytes,
                duplicateFrames: Math.max(0, Number(report.duplicateFrames) || 0),
                invalidFrames: Math.max(0, Number(report.invalidFrames) || 0),
                ackSendFailures: Math.max(0, Number(report.ackSendFailures) || 0),
                rttStatsMs: rttStats,
                jitterMs,
                testId
            };
            if (result.ackSendFailures) result.completion = 'ack-send-failed';
            else if (result.ackBufferedBytes && acknowledgementCount < acknowledgementsSent) result.completion = 'backlog';
            if (reliable || !['acknowledged', 'quiet'].includes(result.completion)) {
                result.unavailable = true;
                if (reliable) {
                    result.connectivity = acknowledgementCount ? 'verified' : 'unverified';
                    result.reason = 'TURN/TCP connectivity ' + result.connectivity + ' (' + acknowledgementCount +
                        '/' + actualSent + ' replies). TCP retransmissions can hide packet loss.';
                } else {
                    result.reason = 'Packet test incomplete: ' + result.completion;
                }
                result.lossPercent = result.transactionLossPercent = null;
                result.forwardLossPercent = result.reverseAcknowledgementLossPercent = null;
            } else {
                results.lossPattern = analyzeLossPattern(actualSent, acknowledgements);
            }
            results.packetLoss = result;
            return result;
        } catch (err) {
            if (err?.name === 'AbortError') throw err;
            if (state.backlog) completion = 'backlog';
            console.error('Packet loss test failed:', err);
            const result = unavailablePacketResult(
                err?.message || 'WebRTC packet test failed',
                actualSent,
                acknowledgements.size,
                testId
            );
            Object.assign(result, { submitted: actualSent, pacing, sendFailures, completion, bufferedBytes: dc?.bufferedAmount ?? 0 });
            if (ice) result.ice = ice;
            if (path) {
                result.path = path.name;
                result.deliveryTransport = path.name === 'turn-tcp' ? 'tcp' : 'udp';
                if (path.name === 'turn-tcp') result.connectivity = 'unverified';
            }
            results.packetLoss = result;
            if (callbacks.onError) callbacks.onError('packetLoss', null, null, err);
            return result;
        } finally {
            try { dc?.close(); } catch (_) {}
            try { pc?.close(); } catch (_) {}
            if (testId && !reported) await cancelPacketTest(testId);
        }
    }

    function throughputValues(samples, direction) {
        const windows = [];
        const fallback = [];
        for (const sample of samples) {
            if (sample.direction !== direction || !Number.isFinite(sample.mbps) ||
                sample.mbps <= 0 || sample.durationMs < 10) continue;
            fallback.push(sample.mbps);
            if (sample.sampleKind === 'window' || sample.profile === 'window') windows.push(sample.mbps);
        }
        return filterOutliers(windows.length > 0 ? windows : fallback);
    }

    function latencyValues(samples, condition, requireOverlap = false) {
        const values = [];
        for (const sample of samples) {
            if (sample.condition !== condition || (requireOverlap && sample.loadOverlapped !== true)) continue;
            if (sample.timingResolutionLimited || !Number.isFinite(sample.rttMs) || sample.rttMs <= 0) continue;
            values.push(sample.rttMs);
        }
        return values;
    }

    /**
     * Calculate the same R-7/IQR summary as the Go client. Baselines tune the
     * window plan but never bias headline throughput when window samples exist.
     */
    function calculateSummary() {
        const download = throughputValues(results.throughputSamples, 'download');
        const upload = throughputValues(results.throughputSamples, 'upload');
        const unloaded = prepareLatency(latencyValues(results.latencySamples, 'unloaded'), 2);
        const downloadLoaded = filterOutliers(latencyValues(results.latencySamples, 'download', true));
        const uploadLoaded = filterOutliers(latencyValues(results.latencySamples, 'upload', true));
        const transactionLoss = results.packetLoss && !results.packetLoss.unavailable
            ? Number(results.packetLoss.transactionLossPercent ?? results.packetLoss.lossPercent)
            : null;

        return {
            downloadMbps: percentile(download, 90),
            uploadMbps: percentile(upload, 90),
            latencyUnloadedMs: unloaded.length ? percentile(unloaded, 50) : null,
            latencyDownloadMs: downloadLoaded.length ? percentile(downloadLoaded, 90) : null,
            latencyUploadMs: uploadLoaded.length ? percentile(uploadLoaded, 90) : null,
            jitterMs: unloaded.length ? jitter(unloaded) : null,
            packetLossPercent: Number.isFinite(transactionLoss) ? transactionLoss : null
        };
    }

    /**
     * Calculate network quality grades
     */
    function calculateQuality(summary) {
        console.log('Quality grading input:', {
            downloadMbps: summary.downloadMbps,
            uploadMbps: summary.uploadMbps,
            latencyUnloadedMs: summary.latencyUnloadedMs,
            jitterMs: summary.jitterMs,
            packetLossPercent: summary.packetLossPercent
        });
        const quality = {
            videoStreaming: gradeStreaming(summary),
            gaming: gradeGaming(summary),
            videoChatting: gradeVideoChatting(summary)
        };
        console.log('Quality grades:', quality);
        return quality;
    }

    function gradeStreaming(s) {
        if (!Number.isFinite(s.latencyUnloadedMs) || !Number.isFinite(s.jitterMs)) return 'Incomplete';
        if (!Number.isFinite(s.packetLossPercent)) return 'Incomplete';
        // Ensure we have valid numbers (NaN comparisons always return false)
        const dl = s.downloadMbps || 0;
        const lat = isNaN(s.latencyUnloadedMs) ? 999 : s.latencyUnloadedMs;
        const jit = isNaN(s.jitterMs) ? 999 : s.jitterMs;
        const loss = s.packetLossPercent;

        if (dl >= 50 && lat <= 25 && jit <= 5 && loss <= 0.5) return 'Great';
        if (dl >= 20 && lat <= 50 && jit <= 15 && loss <= 1.5) return 'Good';
        if (dl >= 10 && lat <= 80 && jit <= 30 && loss <= 3) return 'Okay';
        return 'Poor';
    }

    function gradeGaming(s) {
        if (!Number.isFinite(s.latencyUnloadedMs) || !Number.isFinite(s.jitterMs)) return 'Incomplete';
        if (!Number.isFinite(s.packetLossPercent)) return 'Incomplete';
        // Gaming requires low latency and jitter
        const dl = s.downloadMbps || 0;
        const lat = isNaN(s.latencyUnloadedMs) ? 999 : s.latencyUnloadedMs;
        const jit = isNaN(s.jitterMs) ? 999 : s.jitterMs;
        const loss = s.packetLossPercent;

        if (dl >= 25 && lat <= 20 && jit <= 5 && loss <= 0.1) return 'Great';
        if (dl >= 15 && lat <= 40 && jit <= 10 && loss <= 0.5) return 'Good';
        if (dl >= 5 && lat <= 80 && jit <= 20 && loss <= 1) return 'Okay';
        return 'Poor';
    }

    function gradeVideoChatting(s) {
        if (!Number.isFinite(s.latencyUnloadedMs) || !Number.isFinite(s.jitterMs)) return 'Incomplete';
        if (!Number.isFinite(s.packetLossPercent)) return 'Incomplete';
        // Video chat needs good upload and low latency
        const dl = s.downloadMbps || 0;
        const ul = s.uploadMbps || 0;
        const lat = isNaN(s.latencyUnloadedMs) ? 999 : s.latencyUnloadedMs;
        const jit = isNaN(s.jitterMs) ? 999 : s.jitterMs;
        const loss = s.packetLossPercent;

        if (dl >= 10 && ul >= 5 && lat <= 50 && jit <= 10 && loss <= 1) return 'Great';
        if (dl >= 5 && ul >= 2 && lat <= 100 && jit <= 20 && loss <= 2) return 'Good';
        if (dl >= 2 && ul >= 1 && lat <= 150 && jit <= 40 && loss <= 5) return 'Okay';
        return 'Poor';
    }

    function cleanMeasurements(values) {
        return values.filter(value => Number.isFinite(value) && value > 0);
    }

    function dropWarmup(values, count) {
        const clean = cleanMeasurements(values);
        if (count <= 0) return clean;
        if (count >= clean.length) return [];
        return clean.slice(count);
    }

    /** R-7 linear interpolation: rank = p/100 * (n-1). */
    function percentile(values, p) {
        const sorted = cleanMeasurements(values).sort((a, b) => a - b);
        if (sorted.length === 0) return 0;
        if (p <= 0) return sorted[0];
        if (p >= 100) return sorted[sorted.length - 1];
        const rank = (p / 100) * (sorted.length - 1);
        const lower = Math.floor(rank);
        const upper = Math.ceil(rank);
        if (lower === upper) return sorted[lower];
        const weight = rank - lower;
        return sorted[lower] + (sorted[upper] - sorted[lower]) * weight;
    }

    /** Conservative 1.5-IQR filter, retaining input if removal is destructive. */
    function filterOutliers(values) {
        const clean = cleanMeasurements(values);
        if (clean.length < 4) return clean;
        const q1 = percentile(clean, 25);
        const q3 = percentile(clean, 75);
        const iqr = q3 - q1;
        const lower = q1 - 1.5 * iqr;
        const upper = q3 + 1.5 * iqr;
        const filtered = clean.filter(value => value >= lower && value <= upper);
        return filtered.length * 2 < clean.length ? clean : filtered;
    }

    function prepareLatency(values, warmupCount) {
        return filterOutliers(dropWarmup(values, warmupCount));
    }

    function jitter(values) {
        const clean = cleanMeasurements(values);
        return clean.length === 0 ? 0 : percentile(clean, 90) - percentile(clean, 50);
    }

    function coefficientOfVariation(values) {
        const clean = cleanMeasurements(values);
        if (clean.length < 2) return 0;
        const mean = clean.reduce((sum, value) => sum + value, 0) / clean.length;
        if (mean <= 0) return 0;
        const squared = clean.reduce((sum, value) => sum + (value - mean) ** 2, 0);
        return Math.sqrt(squared / clean.length) / mean * 100;
    }

    /**
     * Helper: Sleep
     */
    function sleep(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    /**
     * Analyze loss pattern from packet loss test
     */
    function analyzeLossPattern(sent, acks) {
        // Single pass: collect losses and compute distribution/early count
        const bucketSize = sent / 10;
        const midpoint = sent / 2;
        const distribution = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
        const losses = [];
        let earlyCount = 0;

        for (let i = 0; i < sent; i++) {
            if (!acks.has(i)) {
                losses.push(i);
                const bucket = Math.min(9, Math.floor(i / bucketSize));
                distribution[bucket]++;
                if (i < midpoint) earlyCount++;
            }
        }

        if (losses.length === 0) {
            return {
                type: 'none',
                burstCount: 0,
                maxBurstLength: 0,
                avgBurstLength: 0,
                lossDistribution: distribution,
                earlyLossPercent: 0,
                lateLossPercent: 0
            };
        }

        // Single pass for burst detection with inline max/sum
        let burstCount = 0;
        let maxBurstLength = 1;
        let totalBurstLength = 0;
        let currentBurst = 1;

        for (let i = 1; i < losses.length; i++) {
            if (losses[i] === losses[i - 1] + 1) {
                currentBurst++;
            } else {
                burstCount++;
                totalBurstLength += currentBurst;
                if (currentBurst > maxBurstLength) maxBurstLength = currentBurst;
                currentBurst = 1;
            }
        }
        // Don't forget the last burst
        burstCount++;
        totalBurstLength += currentBurst;
        if (currentBurst > maxBurstLength) maxBurstLength = currentBurst;

        const avgBurstLength = totalBurstLength / burstCount;
        const earlyLossPercent = (earlyCount / losses.length) * 100;
        const lateLossPercent = 100 - earlyLossPercent;

        // Classify pattern
        let type;
        if (maxBurstLength >= 10 || avgBurstLength > 3) {
            type = 'burst';
        } else if (lateLossPercent > 70) {
            type = 'tail';
        } else {
            type = 'random';
        }

        return {
            type,
            burstCount,
            maxBurstLength,
            avgBurstLength,
            lossDistribution: distribution,
            earlyLossPercent,
            lateLossPercent
        };
    }

    /**
     * Estimate bandwidth from samples
     */
    function estimateBandwidth(samples) {
        // Prefer sustained-window samples. Baselines exist only to size the
        // windows and can be dominated by setup timing on fast links.
        const dlWindows = [];
        const ulWindows = [];
        const dlFallback = [];
        const ulFallback = [];
        for (let i = 0; i < samples.length; i++) {
            const sample = samples[i];
            if (!Number.isFinite(sample.mbps) || sample.mbps <= 0) continue;
            const isWindow = sample.sampleKind === 'window' || sample.profile === 'window';
            if (sample.direction === 'download') {
                dlFallback.push(sample.mbps);
                if (isWindow) dlWindows.push(sample.mbps);
            } else if (sample.direction === 'upload') {
                ulFallback.push(sample.mbps);
                if (isWindow) ulWindows.push(sample.mbps);
            }
        }
        const dlSamples = dlWindows.length > 0 ? dlWindows : dlFallback;
        const ulSamples = ulWindows.length > 0 ? ulWindows : ulFallback;

        function stats(arr) {
            if (arr.length === 0) return { peak: 0, sustained: 0, variability: 0, trend: 'stable' };

            // Single pass for peak, sum, and partial sums for trend
            const n = arr.length;
            const third = Math.floor(n / 3);
            let peak = arr[0];
            let sum = 0;
            let firstThirdSum = 0;
            let lastThirdSum = 0;

            for (let i = 0; i < n; i++) {
                const v = arr[i];
                if (v > peak) peak = v;
                sum += v;
                if (i < third) firstThirdSum += v;
                if (i >= n - third) lastThirdSum += v;
            }

            const mean = sum / n;

            // Second pass for std (unavoidable - need mean first)
            let sumSqDiff = 0;
            for (let i = 0; i < n; i++) {
                const diff = arr[i] - mean;
                sumSqDiff += diff * diff;
            }
            const std = Math.sqrt(sumSqDiff / n);
            const variability = mean > 0 ? std / mean : 0;

            // Get p75 for sustained (requires sort)
            const sorted = [...arr].sort((a, b) => a - b);
            const sustained = sorted[Math.floor(n * 0.75)] || peak;

            // Trend calculation
            let trend = 'stable';
            if (third > 0) {
                const firstThirdAvg = firstThirdSum / third;
                const lastThirdAvg = lastThirdSum / third;
                const change = firstThirdAvg > 0 ? (lastThirdAvg - firstThirdAvg) / firstThirdAvg : 0;
                if (change > 0.1) trend = 'improving';
                else if (change < -0.1) trend = 'degrading';
            }

            return { peak, sustained, variability, trend };
        }

        const dlStats = stats(dlSamples);
        const ulStats = stats(ulSamples);

        return {
            downloadPeakMbps: dlStats.peak,
            downloadSustainedMbps: dlStats.sustained,
            uploadPeakMbps: ulStats.peak,
            uploadSustainedMbps: ulStats.sustained,
            downloadVariability: dlStats.variability,
            uploadVariability: ulStats.variability,
            downloadTrend: dlStats.trend,
            uploadTrend: ulStats.trend
        };
    }

    /**
     * Calculate network quality score (0-100)
     */
    function calculateNetworkQualityScore(summary, bandwidth) {
        // Defensive checks for inputs
        if (!summary || !bandwidth) {
            console.warn('calculateNetworkQualityScore: missing summary or bandwidth');
            return null;
        }

        if (!Number.isFinite(summary.latencyUnloadedMs) || !Number.isFinite(summary.jitterMs)) return null;

        if (!Number.isFinite(summary.packetLossPercent)) {
            console.warn('calculateNetworkQualityScore: packet loss unavailable');
            return null;
        }

        // Ensure we have valid numbers (default to safe values if NaN/undefined)
        const downloadMbps = summary.downloadMbps || 0;
        const latencyMs = isNaN(summary.latencyUnloadedMs) ? 50 : summary.latencyUnloadedMs;
        const jitterMs = isNaN(summary.jitterMs) ? 10 : summary.jitterMs;
        const packetLossPercent = summary.packetLossPercent;
        const downloadVariability = isNaN(bandwidth.downloadVariability) ? 0.1 : bandwidth.downloadVariability;

        // Bandwidth score (0-100)
        const bwScore = Math.min(100,
            (Math.log10(Math.max(1, downloadMbps)) / Math.log10(1000)) * 100
        );

        // Latency score (0-100)
        const latScore = Math.max(0, 100 - (latencyMs * 1.5));

        // Stability score (0-100)
        const jitterPenalty = Math.min(50, jitterMs * 3);
        const variabilityPenalty = Math.min(30, downloadVariability * 100);
        const stabScore = Math.max(0, 100 - jitterPenalty - variabilityPenalty);

        // Reliability score (0-100)
        const reliScore = Math.max(0, 100 - (packetLossPercent * 15));

        // Weighted composite
        const overall = Math.round(
            bwScore * 0.35 + latScore * 0.25 + stabScore * 0.20 + reliScore * 0.20
        );

        // Letter grade
        let grade;
        if (overall >= 95) grade = 'A+';
        else if (overall >= 85) grade = 'A';
        else if (overall >= 70) grade = 'B';
        else if (overall >= 55) grade = 'C';
        else if (overall >= 40) grade = 'D';
        else grade = 'F';

        const descriptions = {
            'A+': 'Exceptional - Suitable for any application',
            'A': 'Excellent - Great for gaming, streaming, and video calls',
            'B': 'Good - Suitable for most online activities',
            'C': 'Fair - May experience occasional issues with demanding applications',
            'D': 'Poor - Expect frequent buffering and lag',
            'F': 'Very Poor - Connection issues likely for most activities'
        };

        console.log('Network quality score calculated:', { overall, grade, bwScore, latScore, stabScore, reliScore });

        return {
            overall,
            components: {
                bandwidth: Math.round(bwScore),
                latency: Math.round(latScore),
                stability: Math.round(stabScore),
                reliability: Math.round(reliScore)
            },
            grade,
            description: descriptions[grade]
        };
    }

    function countWindows(samples, direction) {
        return samples.filter(sample => sample.direction === direction &&
            (sample.sampleKind === 'window' || sample.profile === 'window')).length;
    }

    function countLatency(samples, condition, overlapOnly = false) {
        return samples.filter(sample => sample.condition === condition &&
            !sample.timingResolutionLimited && Number.isFinite(sample.rttMs) && sample.rttMs > 0 &&
            (!overlapOnly || sample.loadOverlapped === true)).length;
    }

    function hasFallbackTiming(samples, latency) {
        for (const sample of samples) {
            if (sample.sampleKind === 'window' && sample.timingSource !== 'aggregate-wall-clock') return true;
        }
        for (const sample of latency) {
            if (sample.timingSource && !['resource-timing', 'websocket-message'].includes(sample.timingSource)) return true;
            if (sample.loadOverlapped && sample.loadTrackingAccurate === false) return true;
        }
        return false;
    }

    /** Five visible gates, matching the Go client and its deductions. */
    function assessTestConfidence(samples, latency, packetLoss, options = {}) {
        const downloadExpected = options.downloadExpected !== false;
        const uploadExpected = options.uploadExpected !== false;
        const warnings = [];

        const downloadValues = throughputValues(samples, 'download');
        const uploadValues = throughputValues(samples, 'upload');
        const unloadedValues = prepareLatency(latencyValues(latency, 'unloaded'), 2);
        const downloadWindows = countWindows(samples, 'download');
        const uploadWindows = countWindows(samples, 'upload');
        const unloadedCount = countLatency(latency, 'unloaded');
        const downloadLoaded = countLatency(latency, 'download', true);
        const uploadLoaded = countLatency(latency, 'upload', true);

        const shortfalls = [];
        function requireCount(label, count, minimum) {
            if (count < minimum) shortfalls.push(`${count} of ${minimum} ${label}`);
        }
        requireCount('measurable idle RTTs', unloadedCount, 10);
        if (downloadExpected) {
            requireCount('download windows', downloadWindows, 3);
            requireCount('RTTs under download load', downloadLoaded, 3);
        }
        if (uploadExpected) {
            requireCount('upload windows', uploadWindows, 3);
            requireCount('RTTs under upload load', uploadLoaded, 3);
        }
        const sampleAdequate = shortfalls.length === 0;

        const downloadCV = coefficientOfVariation(downloadValues);
        const uploadCV = coefficientOfVariation(uploadValues);
        const latencyCV = coefficientOfVariation(unloadedValues);
        let variabilityAcceptable = latencyCV < 50;
        if (downloadExpected) variabilityAcceptable = variabilityAcceptable && downloadCV < 30;
        if (uploadExpected) variabilityAcceptable = variabilityAcceptable && uploadCV < 30;

        let overlapComplete = true;
        if (downloadExpected) overlapComplete = overlapComplete && downloadLoaded >= 3;
        if (uploadExpected) overlapComplete = overlapComplete && uploadLoaded >= 3;
        const packetComplete = packetLoss !== null && packetLoss !== undefined && !packetLoss.unavailable &&
            Number.isFinite(packetLoss.forwardLossPercent) &&
            Number.isFinite(packetLoss.reverseAcknowledgementLossPercent) &&
            Number(packetLoss.acknowledgementsSent) > 0;
        const fallbackTiming = hasFallbackTiming(samples, latency);
        const resolutionLimitedSamples = latency.filter(sample => sample.timingResolutionLimited).length;
        const timingAccurate = !fallbackTiming && resolutionLimitedSamples === 0;

        let score = 100;
        if (!sampleAdequate) {
            score -= 20;
            warnings.push(`Below the high-confidence minimum with ${shortfalls.join(', ')}.`);
        }
        if (!variabilityAcceptable) {
            score -= 25;
            warnings.push('High variability in measurements');
        }
        if (!overlapComplete) {
            score -= 25;
            warnings.push('Loaded-latency overlap was incomplete');
        }
        if (!packetComplete) {
            score -= 20;
            warnings.push('Directional packet-loss test incomplete');
        }
        if (!timingAccurate) {
            score -= 10;
            if (fallbackTiming) warnings.push('Some measurements used fallback timing');
            if (resolutionLimitedSamples) warnings.push('Browser timer resolution limited some latency samples');
        }
        score = Math.max(0, score);

        return {
            overall: score >= 80 ? 'high' : score >= 50 ? 'medium' : 'low',
            overallScore: score,
            metrics: {
                sampleCount: {
                    downloadWindows,
                    uploadWindows,
                    unloadedLatency: unloadedCount,
                    downloadLoadedLatency: downloadLoaded,
                    uploadLoadedLatency: uploadLoaded,
                    adequate: sampleAdequate
                },
                coefficientOfVariation: {
                    download: downloadCV,
                    upload: uploadCV,
                    latency: latencyCV,
                    acceptable: variabilityAcceptable
                },
                loadedOverlap: {
                    downloadAccepted: downloadLoaded,
                    uploadAccepted: uploadLoaded,
                    complete: overlapComplete
                },
                timingAccuracy: { accurate: timingAccurate, fallbackTiming, resolutionLimitedSamples },
                packetTest: { completed: packetComplete }
            },
            warnings
        };
    }

    /**
     * Collect data channel stats from WebRTC peer connection
     */
    async function collectDataChannelStats(pc) {
        try {
            const stats = await pc.getStats();
            let connectionType = 'unknown';
            let localCandidateType = '';
            let remoteCandidateType = '';
            let protocol = '';
            let relayProtocol;
            let bytesSent = 0;
            let bytesReceived = 0;
            let messagesSent = 0;
            let messagesReceived = 0;
            let availableOutgoingBitrate;
            let currentRoundTripTime;

            // Collect candidate IDs for lookups
            const candidateMap = new Map();

            stats.forEach(report => {
                // First pass: collect all candidates
                if (report.type === 'local-candidate' || report.type === 'remote-candidate') {
                    candidateMap.set(report.id, report);
                }
            });

            // Use the transport's actual selection. A successful check on a
            // different pair is not evidence that it carried these probes.
            let activePair;
            stats.forEach(report => {
                if (report.type === 'transport' && report.selectedCandidatePairId)
                    activePair = stats.get(report.selectedCandidatePairId);
            });
            stats.forEach(report => {
                if (!activePair && report.type === 'candidate-pair' && report.state === 'succeeded' &&
                    (report.selected || report.nominated)) activePair = report;
                if (report.type === 'data-channel') {
                    bytesSent = report.bytesSent || 0;
                    bytesReceived = report.bytesReceived || 0;
                    messagesSent = report.messagesSent || 0;
                    messagesReceived = report.messagesReceived || 0;
                }
            });

            // Extract data from active pair
            if (activePair) {
                // Try Chrome-style currentRoundTripTime first
                if (activePair.currentRoundTripTime !== undefined) {
                    currentRoundTripTime = activePair.currentRoundTripTime * 1000;
                }
                // Firefox fallback: calculate from totalRoundTripTime / responsesReceived
                else if (activePair.totalRoundTripTime !== undefined && activePair.responsesReceived > 0) {
                    currentRoundTripTime = (activePair.totalRoundTripTime / activePair.responsesReceived) * 1000;
                }
                if (activePair.availableOutgoingBitrate !== undefined) {
                    availableOutgoingBitrate = activePair.availableOutgoingBitrate;
                }
                // Get candidate types from referenced candidates
                const localCandidate = candidateMap.get(activePair.localCandidateId);
                const remoteCandidate = candidateMap.get(activePair.remoteCandidateId);
                if (localCandidate) {
                    localCandidateType = localCandidate.candidateType;
                    if (localCandidate.protocol) protocol = localCandidate.protocol;
                    relayProtocol = localCandidate.relayProtocol;
                }
                if (remoteCandidate) {
                    remoteCandidateType = remoteCandidate.candidateType;
                }
            }

            // Determine connection type
            if (localCandidateType === 'relay' || remoteCandidateType === 'relay') {
                connectionType = 'relay';
            } else if (localCandidateType === 'srflx' || remoteCandidateType === 'srflx') {
                connectionType = 'srflx';
            } else if (localCandidateType === 'prflx' || remoteCandidateType === 'prflx') {
                connectionType = 'prflx';
            } else if (localCandidateType === 'host' || remoteCandidateType === 'host') {
                connectionType = 'host';
            }

            return {
                connectionType,
                localCandidateType,
                remoteCandidateType,
                protocol,
                relayProtocol,
                bytesSent,
                bytesReceived,
                messagesSent,
                messagesReceived,
                availableOutgoingBitrate,
                currentRoundTripTime
            };
        } catch (e) {
            console.error('Failed to collect data channel stats:', e);
            return null;
        }
    }

    /**
     * Start the full test suite
     */
    async function start() {
        if (isRunning) return;

        isRunning = true;
        resume();
        abortController = new AbortController();
        timingFallbackCount = 0;
        resourceTimingUsed = false;
        closeWebSocketLatency();
        measurementSelection = HTTPTransport.legacySelection();
        transportEvidence = null;
        delete DOWNLOAD_PROFILES.window;
        delete UPLOAD_PROFILES.window;

        // Increase Resource Timing buffer to handle all our requests
        // Default is 150-250 entries which may not be enough
        if (typeof performance.setResourceTimingBufferSize === 'function') {
            performance.setResourceTimingBufferSize(500);
        }
        if (typeof performance.clearResourceTimings === 'function') {
            performance.clearResourceTimings();
        }

        // Reset results
        results = {
            meta: null,
            locations: [],
            throughputSamples: [],
            latencySamples: [],
            discardedLatencySamples: [],
            measurementErrors: [],
            packetLoss: null,
            httpTransport: null,
            startTime: Date.now(),
            endTime: null,
            lossPattern: null,
            dataChannelStats: null,
            bandwidthEstimate: null,
            networkQualityScore: null,
            testConfidence: null
        };

        resetStageOutcomes();

        try {
            // Fetch metadata and locations.
            emitStageChange('meta', 'running');
            if (callbacks.onProgress) callbacks.onProgress('meta', 0);

            const [meta, locations] = await Promise.all([
                fetchMeta(),
                fetchLocations()
            ]);

            results.meta = meta;
            results.locations = locations;

            if (Number.isSafeInteger(meta.maxTransferBytes) && meta.maxTransferBytes > 0) {
                serverMaxTransferBytes = meta.maxTransferBytes;
            } else {
                serverMaxTransferBytes = LEGACY_SERVER_TRANSFER_LIMIT_BYTES;
            }
            serverMaxConcurrentTransfersPerClient = Number.isSafeInteger(meta.maxConcurrentTransfersPerClient) && meta.maxConcurrentTransfersPerClient > 0
                ? meta.maxConcurrentTransfersPerClient
                : 24;
            if (serverMaxConcurrentTransfersPerClient < 2) {
                throw new Error(`Server per-client transfer limit ${serverMaxConcurrentTransfersPerClient} is too low for loaded-latency measurement; need at least 2`);
            }
            measurementProtocolVersion = Number(meta.measurementProtocolVersion) || 0;
            uploadReceiptVersion = Number(meta.uploadReceiptVersion) || 0;
            packetLossFrameVersion = Number(meta.packetLossFrameVersion) || 0;
            if (serverMaxTransferBytes < ALL_DOWNLOAD_PROFILES['1MB'].bytes) {
                throw new Error(`Server transfer limit ${serverMaxTransferBytes} is below the 1MB baseline profile`);
            }
            if (measurementProtocolVersion < REQUIRED_MEASUREMENT_PROTOCOL_VERSION) {
                throw new Error(`Server measurement protocol ${measurementProtocolVersion} is too old; need version ${REQUIRED_MEASUREMENT_PROTOCOL_VERSION}`);
            }
            if (uploadReceiptVersion < REQUIRED_UPLOAD_RECEIPT_VERSION) {
                throw new Error(`Server does not support verified upload receipts (need version ${REQUIRED_UPLOAD_RECEIPT_VERSION})`);
            }

            measurementSelection = HTTPTransport.negotiate(
                meta.measurementCapabilities,
                configuredTransportPreferences()
            );
            transportEvidence = createTransportEvidence(measurementSelection);
            websocketLatency = createWebSocketLatencyManager(measurementSelection);
            updateWebSocketEvidence(websocketLatency);
            results.httpTransport = transportEvidence;
            meta.measurementSelection = HTTPTransport.cloneSelection(measurementSelection);

            if (callbacks.onMetaReceived) {
                callbacks.onMetaReceived(meta, locations);
            }
            emitStageChange('meta', 'succeeded');

            // Run unloaded latency baseline.
            emitStageChange('latency', 'running');
            if (callbacks.onProgress) callbacks.onProgress('latency', 0);
            await warmLatencyConnection('unloaded');
            await runUnloadedLatency();
            emitStageChange('latency', 'succeeded');

            // Warm the connection before the verified download windows. The
            // presentation rail treats this as part of the download stage.
            emitStageChange('download', 'running', { activity: 'warmup' });
            if (callbacks.onProgress) callbacks.onProgress('warmup', 0);
            await runWarmup();

            // Loaded probes are collected inside the selected download and
            // upload windows, so this stage runs concurrently with both.
            emitStageChange('loaded-latency', 'running');
            const overlapErrors = [];
            for (const [direction, measure] of [['download', runDownloadTests], ['upload', runUploadTests]]) {
                if (direction === 'upload') emitStageChange(direction, 'running');
                if (callbacks.onProgress) callbacks.onProgress(direction, 0);
                try {
                    await measure();
                    emitStageChange(direction, 'succeeded');
                } catch (error) {
                    // Keep the failed window out of the ledger. Preserve its
                    // accepted echoes and finish independent measurements.
                    if (!(error instanceof LoadedLatencyError)) throw error;
                    results.latencySamples.push(...error.samples);
                    overlapErrors.push(error.message);
                    emitStageChange(direction, 'failed', { reason: error.message });
                }
            }
            const counts = {
                download: results.latencySamples.filter(sample => sample.condition === 'download' && sample.loadOverlapped === true).length,
                upload: results.latencySamples.filter(sample => sample.condition === 'upload' && sample.loadOverlapped === true).length
            };
            const minimum = requiredSuccessfulRuns(CONFIG.loadedLatencyProbes);
            if (!overlapErrors.length && (counts.download < minimum || counts.upload < minimum)) {
                overlapErrors.push(`Loaded latency requires ${minimum} verified probes in each direction`);
            }
            const overlapFailure = overlapErrors.join('. ');
            if (overlapFailure) {
                emitStageChange('loaded-latency', 'failed', { counts, reason: overlapFailure });
            } else {
                emitStageChange('loaded-latency', 'succeeded', { counts });
            }
            if (callbacks.onProgress) callbacks.onProgress('loaded-latency', 100);

            // Run packet loss test. An unsupported packet frame is an explicit
            // unavailable outcome, not a successful stage and not measured zero.
            while (isPaused) await resumed;
            if (abortController?.signal.aborted) throw new DOMException('Aborted', 'AbortError');
            emitStageChange('packet-loss', 'running');
            if (callbacks.onProgress) callbacks.onProgress('packet-loss', 0);
            const packetResult = await runPacketLossTest();
            if (packetResult?.unavailable) {
                emitStageChange('packet-loss', 'unavailable', {
                    reason: packetResult.reason || 'Packet measurement unavailable'
                });
            } else {
                emitStageChange('packet-loss', 'succeeded');
            }

            results.endTime = Date.now();
            if (overlapFailure) throw new Error(overlapFailure);

            emitStageChange('complete', 'running');

            // Calculate final summary.
            const summary = calculateSummary();
            const quality = calculateQuality(summary);

            // Calculate enhanced metrics.
            results.bandwidthEstimate = estimateBandwidth(results.throughputSamples);
            results.networkQualityScore = calculateNetworkQualityScore(summary, results.bandwidthEstimate);
            results.testConfidence = assessTestConfidence(
                results.throughputSamples,
                results.latencySamples,
                results.packetLoss
            );
            emitStageChange('complete', 'succeeded');

            if (callbacks.onComplete) {
                callbacks.onComplete(results, summary, quality);
            }

            return { results, summary, quality };
        } catch (err) {
            failRunningStages(err);
            if (err.name !== 'AbortError') {
                console.error('Speed test failed:', err);
                if (callbacks.onError) {
                    callbacks.onError('general', null, null, err);
                }
            }
            throw err;
        } finally {
            updateWebSocketEvidence(websocketLatency);
            closeWebSocketLatency();
            isRunning = false;
            abortController = null;
        }
    }

    /**
     * Stop the test
     */
    function stop() {
        if (abortController) {
            abortController.abort();
        }
        closeWebSocketLatency();
        isRunning = false;
        resume();
    }

    /**
     * Pause the test
     */
    function pause() {
        if (isPaused) return;
        isPaused = true;
        resumed = new Promise(resolve => { releasePause = resolve; });
    }

    /**
     * Resume the test
     */
    function resume() {
        isPaused = false;
        releasePause?.();
        releasePause = resumed = undefined;
    }

    /**
     * Get current results
     */
    function getResults() {
        return results;
    }

    function getStageOutcomes() {
        const copy = {};
        for (const [stage, change] of Object.entries(stageOutcomes)) {
            copy[stage] = { ...change };
        }
        return copy;
    }

    /**
     * Check if test is running
     */
    function getIsRunning() {
        return isRunning;
    }

    /**
     * Check if test is paused
     */
    function getIsPaused() {
        return isPaused;
    }

    /**
     * Export results as JSON
     */
    function exportResults() {
        const summary = calculateSummary();
        const quality = calculateQuality(summary);

        const report = { ...results, summary, quality, stageOutcomes: getStageOutcomes() };
        return globalThis.NetspeedEvidence?.asciiJSON(report) ?? JSON.stringify(report, null, 2);
    }

    // Public API
    const api = {
        setCallbacks,
        start,
        stop,
        pause,
        resume,
        getResults,
        getStageOutcomes,
        getIsRunning,
        getIsPaused,
        exportResults,
        calculateSummary,
        calculateQuality,
        fetchMeta,
        fetchLocations,
        DOWNLOAD_PROFILES,
        UPLOAD_PROFILES,
        CONFIG
    };

    // Keep low-level measurement hooks out of the browser API while making the
    // wire contract directly testable under Node.
    if (typeof module !== 'undefined' && module.exports) {
        api.__test = {
            fetchMeta,
            fetchLocations,
            apiURL,
            requestCredentialsMode,
            xhrCanHonorCredentials,
            runDownload,
            runUpload,
            runLatencyProbe,
            runUnloadedLatency,
            runLatencyAttempt,
            warmLatencyConnection,
            runWarmup,
            connectionReuseEvidence,
            selectWindowPlan,
            createLoadActivity,
            liveMbps,
            windowPreview,
            uploadPreviewBytes,
            createStreamingUploadBody,
            runLoadedLatencyProbes,
            runThroughputWindow,
            encodePacketFrame,
            decodePacketFrame,
            validatePacketReport,
            sendPacketTrain,
            runPacketLossTest,
            gatherRelayOffer,
            gatherPacketRelay,
            waitForPacketChannel,
            percentile,
            prepareLatency,
            calculateJitter: jitter,
            coefficientOfVariation,
            assessTestConfidence,
            calculateSummary,
            emitStageChange,
            resetStageOutcomes,
            failRunningStages,
            getStageOutcomes,
            setResults(value) { results = value; },
            setMeasurementTransport(capabilities, preferences = {}) {
                closeWebSocketLatency();
                measurementSelection = HTTPTransport.negotiate(capabilities, preferences);
                transportEvidence = createTransportEvidence(measurementSelection);
                websocketLatency = createWebSocketLatencyManager(measurementSelection);
                updateWebSocketEvidence(websocketLatency);
                return HTTPTransport.cloneSelection(measurementSelection);
            },
            closeWebSocketLatency,
            getMeasurementTransport() { return HTTPTransport.cloneSelection(measurementSelection); },
            getTransportEvidence() { return transportEvidence ? JSON.parse(JSON.stringify(transportEvidence)) : null; },
            supportsStreamingRequestBodies,
            resetRequestStreamingSupport() { requestStreamingSupport = undefined; },
            setServerCapabilities(maxBytes, receiptVersion, protocolVersion = 2, frameVersion = 1, maxClientTransfers = 24) {
                serverMaxTransferBytes = maxBytes;
                serverMaxConcurrentTransfersPerClient = maxClientTransfers;
                uploadReceiptVersion = receiptVersion;
                measurementProtocolVersion = protocolVersion;
                packetLossFrameVersion = frameVersion;
            }
        };
    }

    return api;
})();

// Export for module systems
if (typeof module !== 'undefined' && module.exports) {
    module.exports = SpeedTest;
}
