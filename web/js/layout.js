/* Shared measurement components, composed for each presentation's purpose. */
(function (root) {
    'use strict';
    const placeholder = '<span class="placeholder" aria-label="Not measured">-</span>';
    const value = id => `<span id="${id}">${placeholder}</span>`;
    const row = (label, id) => `<div><dt>${label}</dt><dd>${value(id)}</dd></div>`;
    const stages = [
        ['meta', 'Handshake', 'overview'], ['latency', 'Idle latency', 'latency'],
        ['download', 'Download', 'throughput'], ['upload', 'Upload', 'throughput'],
        ['loaded-latency', 'Load response', 'latency'], ['packet-loss', 'Packet path', 'packet'],
        ['complete', 'Analysis', 'overview']
    ];
    // Keep the sequence on one 80-column line. Retain full labels for status and accessibility.
    const terminalLabels = { latency: 'Idle RTT', download: 'Down', upload: 'Up', 'loaded-latency': 'Loaded RTT', 'packet-loss': 'Packets' };
    const sections = [
        ['overview', 'Overview'], ['throughput', 'Throughput'], ['latency', 'Latency'],
        ['packet', 'Packet delivery'], ['transport', 'Transport & verification'], ['raw', 'Raw evidence']
    ];

    // All icons are decorative. The labels and units stay in the DOM.
    const icons = {
        sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.4 1.4m11.2 11.2L19 19M5 19l1.4-1.4M17.6 6.4 19 5"/>',
        moon: '<path d="M21 14A9 9 0 0 1 10 3a9.1 9.1 0 1 0 11 11Z"/>',
        play: '<path d="M6 4a1.5 1.5 0 0 1 2.25-1.3l13 8a1.5 1.5 0 0 1 0 2.6l-13 8A1.5 1.5 0 0 1 6 20Z" stroke="none" fill="currentColor"/>',
        again: '<path d="M3 12a9 9 0 1 0 3-6.7L3 8m0-6v6h6"/>',
        download: '<circle cx="12" cy="12" r="9.5"/><path d="M12 7v10m-4-4 4 4 4-4"/>',
        upload: '<circle cx="12" cy="12" r="9.5"/><path d="M12 17V7m-4 4 4-4 4 4"/>',
        latency: '<path d="M2 12h5l3-9 4 18 3-9h5"/>',
        jitter: '<path d="M3 10v4m4.5-8v12M12 3v18m4.5-13v8M21 10v4"/>',
        loss: '<path d="m3 7 9-5 9 5-9 5-9-5Zm0 5 9 5 9-5M3 17l9 5 3.5-2M19 18l2-1"/>',
        network: '<circle cx="12" cy="12" r="9.5"/><ellipse cx="12" cy="12" rx="4.25" ry="9.5"/><path d="M2.5 12h19"/>',
        server: '<rect x="2.5" y="4" width="19" height="7" rx="2"/><rect x="2.5" y="13" width="19" height="7" rx="2"/><path d="M6 7.5h1m-1 9h1"/>',
        info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5m0-9v.3"/>',
        share: '<circle cx="5" cy="12" r="3"/><circle cx="18" cy="5" r="3"/><circle cx="18" cy="19" r="3"/><path d="m8 10.5 7-4m-7 7 7 4"/>',
        save: '<path d="M12 3v12m-5-5 5 5 5-5M3 15v5h18v-5"/>'
    };
    const icon = name => `<svg class="icon icon-${name}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icons[name]}</svg>`;

    function measurementNotes(showIcon = false) {
        return `<div class="measurement-notes" id="measurementNotes" role="status" hidden>
            <h3>${showIcon ? icon('info') : ''}<span id="measurementNoteTitle"></span></h3>
            <ul id="measurementNoteList" aria-labelledby="measurementNoteTitle"></ul>
        </div>`;
    }

    const githubLink = '<a href="https://github.com/yellowman/netspeed" target="_blank" rel="noopener">GitHub</a>';

    function siteNav(variant, customLogo) {
        const brand = customLogo
            ? '<img class="site-logo" src="img/site-logo" alt="Speed test">'
            : '<img src="img/logo.svg" alt="NetSpeed" width="56" height="40"><span aria-hidden="true">NetSpeed</span>';
        return `<header class="app-nav">
            <a class="wordmark" href="index.html" data-interface-link="standard">${brand}</a>
            <nav aria-label="Presentation">
                <a href="index.html" data-interface-link="standard"${variant === 'standard' ? ' aria-current="page"' : ''}>Speed test</a>
                <a href="alternate.html" data-interface-link="alternate"${variant === 'alternate' ? ' aria-current="page"' : ''}>Observatory</a>
                <a href="phosphor.html" data-interface-link="phosphor">Phosphor</a>
            </nav>
            <div class="nav-tools">
                <button class="text-button" id="themeToggle" aria-label="Toggle dark/light mode">${icon('sun')}${icon('moon')}</button>
            </div>
        </header>`;
    }

    // Decorative waves, separate from the measured traces. The dial uses
    // the same completed-stage percentage as the other two presentations.
    function dial() {
        const waves = Array.from({ length: 40 }, (_, n) => {
            const y = (n - 20) * 5;
            return `<path d="M0 ${170 + y} C180 ${370 - y} 255 ${-70 + y} 450 ${154 + y * .6} S660 180 720 180 S908 ${95 + y} 1040 ${180 - y * .6} S1280 ${400 + y} 1440 ${110 - y}"/>`;
        });
        // Separate the two ribbons so their crests can pass each other without
        // recalculating the curves on the measurement thread.
        const ribbon = paths => `<div class="ribbon"><svg preserveAspectRatio="none" viewBox="0 0 1440 360">
            <g fill="none" stroke="url(#spectrum)" stroke-width=".85">${paths.join('')}</g>
        </svg></div>`;
        return `<div class="signal" aria-hidden="true">
            <svg width="0" height="0">
            <defs><linearGradient id="spectrum">
                <stop stop-color="var(--down)" stop-opacity=".12"/>
                <stop offset=".24" stop-color="var(--down)"/>
                <stop offset=".49" stop-color="var(--accent)" stop-opacity=".12"/>
                <stop offset=".76" stop-color="var(--up)"/>
                <stop offset="1" stop-color="var(--up)" stop-opacity=".14"/>
            </linearGradient></defs>
            </svg>
            ${ribbon(waves.slice(0, 20))}${ribbon(waves.slice(20))}
        </div>
        <div class="dial">
            <div class="scale dial-ticks" aria-hidden="true">
                <svg viewBox="0 0 300 300">
                    <circle cx="150" cy="150" r="144" pathLength="120" stroke-dasharray=".16 .84" stroke-width="9"/>
                    <circle cx="150" cy="150" r="146" pathLength="12" stroke-dasharray=".023 .977" stroke-width="14"/>
                </svg>
            </div>
            <div class="scale dial-sweep" aria-hidden="true">
                <svg viewBox="0 0 300 300">
                    <circle class="dial-track" cx="150" cy="150" r="129"/>
                    <circle class="dial-progress" cx="150" cy="150" r="129" pathLength="100" transform="rotate(-90 150 150)"/>
                    <path class="dial-pointer" d="M150 16v10"/>
                </svg>
            </div>
            <button class="btn btn-primary" id="startTestBtn">${icon('play')}${icon('again')}<span>Run test</span></button>
            <div class="dial-live">
                <span data-stage-label>Ready</span>
                <strong data-progress-percent>0%</strong>
                <button class="btn" id="pauseTestBtn" disabled>Pause</button>
            </div>
        </div>`;
    }

    function standardHeader() {
        const metrics = [
            ['download', 'Download', 'downloadSpeed', 'Mbps', 'downloadUnit'],
            ['upload', 'Upload', 'uploadSpeed', 'Mbps', 'uploadUnit'],
            ['latency', 'Latency', 'latencyValue', 'ms'],
            ['jitter', 'Jitter', 'jitterValue', 'ms'],
            ['loss', 'Packet loss', 'packetLossValue', '%', 'packetLossUnit']
        ];
        return `<section class="result-header" aria-label="Speed test">
            <div class="action-bar">
                <div class="control">${dial()}</div>
                <div class="progress-inline" id="progressContainer">
                    <h1 id="progressStatus" role="status">Ready to test</h1><span id="testTimestamp"></span>
                    <div class="progress-track"><div id="progressFill"></div></div>
                </div>
            </div>
            <dl class="primary-metrics">${metrics.map(([name, label, id, unit, unitId]) => `
                <div class="metric" data-metric="${name}">
                    <dt${name === 'latency' ? ' title="Unloaded latency"' : ''}>${icon(name)}${label}</dt>
                    <dd class="metric-reading">${value(id)}<span class="metric-unit"${unitId ? ` id="${unitId}"` : ''}>${unit}</span></dd>
                </div>`).join('')}
            </dl>
            <div class="endpoints">
                <div><span>${icon('network')}Network</span><strong id="networkInfo">Finding network...</strong></div>
                <div><span>${icon('server')}Test server</span><strong id="serverLocation">Finding server...</strong></div>
            </div>
            <footer class="app-footer">
                <div class="footer-tools">
                    <button class="text-button" id="aboutTest">${icon('info')}How it works</button>
                    <button class="text-button" data-open-evidence="overview">View details</button>
                </div>
                <div class="result-tools">
                    <button class="text-button" id="shareBtn" disabled>${icon('share')}Share result</button>
                    <button class="text-button" id="downloadResultsBtn" disabled>${icon('save')}Export JSON</button>
                </div>
                ${githubLink}
            </footer>
        </section>`;
    }

    function terminalMetrics() {
        return `<table class="terminal-metrics"><thead><tr><th scope="col">RESULT</th><th scope="col">DOWN</th><th scope="col">UP</th><th scope="col">RTT</th><th scope="col">JITTER</th><th scope="col">LOSS</th></tr></thead>
            <tbody><tr><th scope="row">VALUE</th><td>${value('downloadSpeed')}</td><td>${value('uploadSpeed')}</td><td>${value('latencyValue')}</td><td>${value('jitterValue')}</td><td>${value('packetLossValue')}</td></tr><tr><th scope="row">UNIT</th><td id="downloadUnit">Mbps</td><td id="uploadUnit">Mbps</td><td>ms</td><td>ms</td><td id="packetLossUnit">%</td></tr></tbody></table>`;
    }

    function instrumentReadout() {
        const readings = [
            ['Download', 'downloadSpeed', 'Mbps', 'downloadUnit', 'throughput', 'data-direction="download"', 'download'],
            ['Upload', 'uploadSpeed', 'Mbps', 'uploadUnit', 'throughput', 'data-direction="upload"', 'upload'],
            ['Unloaded latency', 'latencyValue', 'ms', '', 'latency', 'data-condition="unloaded"', 'latency'],
            ['Jitter', 'jitterValue', 'ms', '', 'latency', 'data-condition="unloaded"', 'jitter'],
            ['Packet loss', 'packetLossValue', '%', 'packetLossUnit', 'packet', '', 'loss']
        ];
        return `<dl class="instrument-readout" aria-label="Measurement readout">${readings.map(([label, id, unit, unitId, section, attributes, name]) => `
            <div class="metric" data-metric="${name}">
                <dt><button class="figure-selection" data-inspect="${section}" ${attributes} aria-pressed="false">${icon(name)}${label}</button></dt>
                <dd class="metric-reading">${value(id)}<span class="metric-unit" ${unitId ? `id="${unitId}"` : ''}>${unit}</span></dd>
            </div>`).join('')}</dl>`;
    }

    function observatoryHeader() {
        return `<section class="result-header" aria-labelledby="resultTitle">
            <div class="result-heading">
                <h1 id="resultTitle">Measurement console</h1>
                <time data-live-clock aria-label="Local time"></time>
            </div>
            <div class="result-context">
                <span>${icon('server')}<span id="serverLocation">Finding server...</span></span>
                <span>${icon('network')}<span id="networkInfo">Finding network...</span></span>
                <span id="testTimestamp">Not measured yet</span>
            </div>
            ${instrumentReadout()}
            <div class="action-bar">
                <div class="action-buttons">
                    <button class="btn btn-primary" id="startTestBtn">${icon('play')}<span>Run test</span></button>
                    <button class="btn btn-primary" id="pauseTestBtn" disabled>Pause</button>
                    <button class="text-button" data-open-evidence="overview">View details</button>
                    <button class="text-button" id="shareBtn" disabled>${icon('share')}Share result</button>
                    <button class="text-button" id="downloadResultsBtn" disabled>${icon('save')}Export JSON</button>
                </div>
                <div class="progress-inline" id="progressContainer">
                    <div class="result-state"><span data-stage-label>Ready</span><span data-progress-percent>0%</span></div>
                    <span id="progressStatus" role="status">Ready to test</span>
                    <div class="progress-track"><div id="progressFill"></div></div>
                </div>
            </div>
        </section>`;
    }

    function throughput(direction, title, graphical) {
        return `<figure class="measurement-figure" data-measurement="throughput" data-direction="${direction}">
            <figcaption><h3><button class="figure-selection" data-inspect="throughput" data-direction="${direction}">${title}</button></h3><span>Transfer samples ${graphical ? '(Mbps)' : '| Mbps'}</span></figcaption>
            <div class="throughput-plot" id="${direction}Sparkline" role="group" aria-label="${title} transfer rates"><span class="empty-figure">Awaiting measurement</span></div>
            <p class="measurement-strip" id="${direction}MeasurementStrip" hidden></p>
            <div class="figure-summary"><span>${value(`${direction}Sustained`)} sustained</span><span id="${direction}Range">-</span></div>
            <button class="evidence-link text-button" data-open-evidence="throughput" data-direction="${direction}" id="${direction}EvidenceLine">View transfer evidence</button>
        </figure>`;
    }

    function latency(condition, title) {
        return `<figure class="measurement-figure latency-figure" data-measurement="latency" data-condition="${condition}" id="${condition}LatencyAccordion">
            <figcaption><h3><button class="figure-selection" data-inspect="latency" data-condition="${condition}">${title}</button></h3><span id="${condition}LatencyCount">0 samples</span></figcaption>
            <div class="latency-summary" id="${condition}LatencySummary">${placeholder}</div>
            <p class="latency-delta" id="${condition}LatencyDelta"></p>
            <div class="latency-box-plot" id="${condition}LatencyBoxPlot" data-tooltip-target="boxplot"></div>
            <button class="evidence-link text-button" data-open-evidence="latency" data-condition="${condition}" id="${condition}LatencyEvidenceLine">View sample evidence</button>
        </figure>`;
    }

    function overview() {
        return `<div id="overviewEvidence"></div><details class="event-history"><summary>Recorded measurement events</summary><p class="evidence-note">Client progress-callback observations, not server timestamps. Full history is retained in JSON.</p><div id="eventHistory">No event history recorded.</div></details><div class="extended-grid">
            <section><h3>Connection</h3><dl class="evidence-table">${row('Client IP', 'ipAddress')}${row('Network type', 'connectionType')}${row('Client location', 'clientLocation')}${row('Timezone', 'clientTimezone')}${row('Server distance', 'serverDistance')}</dl><div id="mapContainer" class="connection-map"></div></section>
            <section><h3>Quality assessment</h3><div class="quality-heading">${value('overallScore')}<span id="scoreGrade">-</span></div><p id="scoreDescription">Awaiting measurement</p>
                <dl class="evidence-table">${['bandwidth', 'latency', 'stability', 'reliability'].map(name => `<div><dt>${name[0].toUpperCase() + name.slice(1)}</dt><dd>${value(`${name}Score`)}<span class="quiet-meter"><span id="${name}Bar"></span></span></dd></div>`).join('')}</dl>
                <dl class="evidence-table">${[['Streaming', 'streamingGrade'], ['Gaming', 'gamingGrade'], ['Video calls', 'videoChatGrade']].map(([label, id]) => `<div><dt>${label}</dt><dd id="${id}" class="grade"><span class="grade-text">-</span></dd></div>`).join('')}</dl>
            </section></div>`;
    }

    function throughputDetails() {
        return `<div class="extended-grid">${['download', 'upload'].map(direction => `<section><h3>${direction === 'download' ? 'Download' : 'Upload'}</h3>
            <dl class="evidence-table">${row('Peak', `${direction}Peak`)}${row('Variability', `${direction}Variability`)}${row('Trend', `${direction}Trend`)}</dl>
            <div id="${direction}WindowEvidence"></div><div class="tests-list" id="${direction}TestsGrid"></div></section>`).join('')}</div>`;
    }

    function latencyDetails() {
        return `<div class="latency-detail-grid">${[['unloaded', 'Unloaded'], ['download', 'During download'], ['upload', 'During upload']].map(([condition, title]) => `<section><h3>${title}</h3><div id="${condition}LatencyEvidence"></div>
            <div class="latency-chart-container" id="${condition}LatencyChart"></div>
            ${condition === 'unloaded' ? `<dl class="evidence-table">${row('Minimum', 'unloadedMin')}${row('Median', 'unloadedMedian')}${row('Maximum', 'unloadedMax')}</dl>` : `<table><thead><tr><th>Sample</th><th>RTT</th></tr></thead><tbody id="${condition}LatencyTable"></tbody></table>`}
            <div id="${condition}SampleEvidence"></div></section>`).join('')}</div>`;
    }

    function packetDetails() {
        return `<div class="extended-grid"><section><h3>Directional delivery</h3><div id="packetEvidence"></div><dl class="evidence-table">${row('Minimum RTT', 'rttMin')}${row('RTT jitter', 'rttJitter')}${row('Loss pattern', 'lossTypeBadge')}${row('Loss bursts', 'burstCount')}${row('Longest burst', 'maxBurst')}${row('Average burst', 'avgBurst')}</dl><div class="loss-timeline" id="lossTimeline"></div><div class="quiet-meter"><div id="packetLossFill"></div></div></section>
            <section><h3>Selected path</h3><dl class="evidence-table">${row('Candidate', 'webrtcConnectionBadge')}${row('Protocol', 'webrtcProtocol')}${row('ICE RTT', 'iceRtt')}</dl><div id="dataChannelEvidence"></div></section></div>`;
    }

    function transportDetails() {
        return `<div class="extended-grid"><section><h3>Transport selection</h3><dl class="evidence-table transport-evidence">${row('Latency transport', 'evidenceTransport')}${row('Connection reuse', 'evidenceReuse')}${row('Discarded probes', 'evidenceDiscarded')}${row('Fallback', 'evidenceFallback')}${row('Payload / framing', 'evidencePayload')}${row('Response checks', 'evidenceVerification')}</dl><div id="transportEvidence"></div></section>
            <section><h3>Confidence</h3><span id="confidenceBadge">Not measured</span><dl class="evidence-table confidence-evidence">${[['Samples', 'sampleCount'], ['Variability', 'variability'], ['Timing', 'timing'], ['Loaded overlap', 'connection']].map(([label, id]) => `<div><dt><span id="${id}Icon" class="confidence-icon" aria-hidden="true"></span>${label}</dt><dd id="${id}Detail">Not measured</dd></div>`).join('')}</dl><div class="confidence-warnings" id="confidenceWarnings"></div><button class="text-button" id="learnMoreBtn">Measurement methodology</button></section></div>`;
    }

    function render(variant = 'standard', customLogo = false) {
        if (!['standard', 'alternate', 'phosphor'].includes(variant)) throw new Error('Unknown presentation');
        const standard = variant === 'standard';
        const expert = variant === 'alternate';
        const terminal = variant === 'phosphor';
        const panels = { overview: overview(), throughput: throughputDetails(), latency: latencyDetails(), packet: packetDetails(), transport: transportDetails(), raw: '<div class="raw-actions"><button class="btn" id="copyEvidenceBtn" disabled>Copy JSON</button><button class="btn" id="downloadEvidenceBtn" disabled>Download JSON</button></div><p class="evidence-note">Full result, including capabilities, samples, rejected probes, and verification receipts. Shared links contain a compact subset.</p><pre id="rawEvidence" tabindex="0">No measurement yet.</pre>' };
        const html = `<div class="app-shell">
            ${terminal ? `<header class="app-nav">
                <a class="wordmark" href="index.html" data-interface-link="standard">NETSPEED / LINK ANALYZER</a>
                <div class="nav-tools"><time data-live-clock aria-label="Local time"></time>
                    <label class="terminal-width">Columns <select id="terminalColumns" aria-label="Terminal columns"><option value="40">40</option><option value="80">80</option><option value="132" selected>132</option></select></label>
                    <button class="text-button" id="themeToggle" aria-label="Toggle dark/light mode"><span class="theme-icon">Light</span> mode</button>
                </div>
            </header>` : siteNav(variant, customLogo)}
            <main>
                ${standard ? standardHeader() : expert ? observatoryHeader() : `<section class="result-header" aria-labelledby="resultTitle">
                    <div class="result-heading"><div><p class="presentation-label">Phosphor | Instrument mode</p><h1 id="resultTitle">Network performance</h1></div><div class="result-state"><span data-stage-label>Ready</span><span data-progress-percent>0%</span></div></div>
                    <div class="result-context"><span id="serverLocation">Finding server...</span><span id="networkInfo">Finding network...</span><span id="testTimestamp">Not measured yet</span></div>
                    ${terminalMetrics()}${measurementNotes()}
                    <div class="action-bar"><div class="action-buttons"><button class="btn btn-primary" id="startTestBtn"><span>Run test</span></button><button class="btn" id="pauseTestBtn" disabled><span>Pause</span></button><button class="text-button" id="shareBtn" disabled>Share result</button><button class="text-button" id="downloadResultsBtn" disabled>Export JSON</button><button class="text-button" data-open-evidence="overview">View details</button></div><div class="progress-inline" id="progressContainer"><span id="progressStatus" role="status">Ready to test</span><div class="progress-track"><div id="progressFill"></div></div></div></div>
                    <nav class="function-keys" aria-label="Terminal shortcuts"><button data-open-evidence="overview">F1 Details</button><button data-open-evidence="throughput">F2 Throughput</button><button data-open-evidence="latency">F3 Latency</button><button data-open-evidence="packet">F4 Packet</button><button id="terminalBack">Esc Back</button></nav>
                </section>`}
                <ol class="stage-rail progress-rail" aria-label="Measurement sequence">${stages.map(([stage, label, section], index) => `<li data-progress-stage="${stage}" data-label="${label}" data-outcome="pending"><button class="stage-select" data-inspect="${section}" ${stage === 'download' || stage === 'upload' ? `data-direction="${stage}"` : stage === 'latency' ? 'data-condition="unloaded"' : stage === 'loaded-latency' ? 'data-condition="download"' : ''} aria-pressed="false"><span class="stage-marker" aria-hidden="true">${index + 1}</span><b>${terminal ? terminalLabels[stage] || label : label}</b><span data-stage-state>Pending</span><time data-stage-time></time></button></li>`).join('')}</ol>
                <div class="measurement-layout"><div class="measurement-content">
                    <section class="measurement-section" aria-labelledby="throughputTitle"><div class="section-heading"><h2 id="throughputTitle">Throughput</h2><span>Payload rates across measured transfers</span></div><div class="throughput-grid">${throughput('download', 'Download', !terminal)}${throughput('upload', 'Upload', !terminal)}</div>
                        ${expert ? '<section class="acquisition-ledger" aria-labelledby="acquisitionTitle"><div class="section-heading"><h3 id="acquisitionTitle">Load-window ledger</h3><span>Aggregate payload / wall time</span></div><div id="acquisitionLedger">No load windows recorded.</div></section>' : ''}
                    </section>
                    <section class="measurement-section" aria-labelledby="latencyTitle"><div class="section-heading"><h2 id="latencyTitle">Latency under load</h2><span>Median and distribution ${terminal ? '| ms' : '(ms)'}</span></div><div class="latency-grid">${latency('unloaded', 'Unloaded')}${latency('download', 'During download')}${latency('upload', 'During upload')}</div></section>
                    <section class="measurement-section measurement-ledger" aria-labelledby="deliveryTitle"><div class="section-heading"><h2 id="deliveryTitle"><button class="figure-selection" data-inspect="packet">Packet delivery</button></h2><span id="packetLossBadge">Not measured</span></div><p id="packetLossDetail">Directional delivery is measured separately from HTTP throughput.</p><dl class="delivery-summary">${row('Packets received', 'packetsReceived')}${row('Median RTT', 'rttMedian')}${row('p90 RTT', 'rttP90')}${row('Path', 'connectionPath')}</dl><button class="evidence-link text-button" data-open-evidence="packet">View packet and connection evidence</button></section>
                </div><aside class="measurement-evidence evidence-inspector" aria-labelledby="inspectorTitle"><div class="section-heading">${expert ? '<p class="inspector-kicker">Measurement inspector</p>' : ''}<h2 id="inspectorTitle">${expert ? 'Download' : 'Overview'} / evidence</h2></div><div id="inspectorContent">Select a measurement or stage to inspect its evidence.</div><button class="text-button" id="inspectorDetailsBtn" data-open-evidence="${expert ? 'throughput' : 'overview'}">Open full details</button></aside></div>
                ${expert ? measurementNotes(true) : ''}
                ${expert ? '<section class="evidence-stream" aria-labelledby="streamTitle"><div class="section-heading"><h2 id="streamTitle">Observation stream</h2><span>Client callback times <button class="text-button" data-open-evidence="overview">Full history</button></span></div><div id="recentEvents">Waiting for recorded observations.</div></section>' : ''}
                ${standard ? `
                    <section class="connection-ribbon" id="connectionRibbon" aria-label="Observed connection paths" hidden></section>
                    <p class="measurement-signature" id="measurementSignature" hidden></p>
                    ${measurementNotes(true)}
                ` : ''}
                <details class="details-workspace details-section" id="detailsWorkspace" ${expert ? 'open' : ''}><summary>Details &amp; evidence</summary>
                    ${terminal ? `<label class="inspection-command">SHOW <select id="consoleSection" aria-label="Inspection section">${sections.map(([id, label]) => `<option value="${id}">${label.toUpperCase()}</option>`).join('')}</select></label>` : ''}
                    <div class="evidence-tabs" role="tablist" aria-label="Measurement details">${sections.map(([id, label], index) => `<button id="tab-${id}" role="tab" aria-controls="panel-${id}" aria-selected="${index === 0}" tabindex="${index === 0 ? 0 : -1}" data-evidence-tab="${id}">${label}</button>`).join('')}</div>
                    ${sections.map(([id]) => `<section class="evidence-panel" id="panel-${id}" role="tabpanel" aria-labelledby="tab-${id}" tabindex="0" ${id === 'overview' ? '' : 'hidden'}>${panels[id]}</section>`).join('')}
                </details>
            </main>
            ${standard ? '' : expert ? `<footer class="app-footer">${githubLink}</footer>` : `<footer class="app-footer"><nav aria-label="Presentation"><a href="index.html" data-interface-link="standard">Standard</a><a href="alternate.html" data-interface-link="alternate" ${expert ? 'aria-current="page"' : ''}>Observatory</a><a href="phosphor.html" data-interface-link="phosphor" ${terminal ? 'aria-current="page"' : ''}>Phosphor</a></nav>${githubLink}</footer>`}
        </div>
        <div class="modal" id="learnMoreModal" role="dialog" aria-modal="true" aria-labelledby="methodologyTitle" hidden><div class="modal-backdrop"></div><div class="modal-content"><button class="text-button" id="modalClose" aria-label="Close methodology">Close</button><h2 id="methodologyTitle">What this test measures</h2><p>Throughput is payload delivered over measured transfers. Latency is measured on a warmed connection; loaded latency accepts probes that overlap a transfer. Packet delivery uses a separate WebRTC path.</p><p>Transport, timing, sample counts, and verification evidence help explain each result. Missing or below-resolution samples are not invented measurements.</p><p>Results describe this path and this moment, not a guarantee of future performance.</p></div></div>
        <div class="toast" id="toast" role="status"><span class="toast-message"></span></div>`;
        return html;
    }

    if (typeof module === 'object' && module.exports) module.exports = { render };
    if (root.document) root.document.getElementById('app').innerHTML = render(root.document.body.dataset.interface, root.document.body.hasAttribute('data-custom-logo'));
})(typeof window === 'object' ? window : globalThis);
