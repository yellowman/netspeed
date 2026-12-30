/**
 * Main application logic for netspeed UI
 */

(function() {
    'use strict';

    // Application state
    const state = {
        meta: null,
        locations: [],
        summary: null,
        quality: null,
        isRunning: false,
        isPaused: false,
        currentStage: 'idle',
        stageOutcomes: {},
        measurementEvents: [],
        downloadSamples: [],
        uploadSamples: [],
        latencySamples: [],
        testStartTime: null,
        timingWarningShown: false,
        timingFallbackCount: 0,
        mapRendered: false
    };

    // DOM element cache
    const elements = {};

    /**
     * Initialize the application
     */
    function init() {
        cacheElements();
        setupEventListeners();
        setupTheme();

        // Check if viewing shared results
        const isSharedView = checkForSharedResults();

        // Load server info (unless viewing shared results)
        if (!isSharedView) {
            loadInitialData();
        }
    }

    /**
     * Cache frequently accessed DOM elements
     */
    function cacheElements() {
        elements.startButton = document.getElementById('startTestBtn');
        elements.pauseButton = document.getElementById('pauseTestBtn');
        elements.shareButton = document.getElementById('shareBtn');
        elements.downloadButton = document.getElementById('downloadResultsBtn');
        elements.themeToggle = document.getElementById('themeToggle');

        // Hero metrics
        elements.downloadValue = document.getElementById('downloadSpeed');
        elements.downloadUnit = document.getElementById('downloadUnit');
        elements.downloadSparkline = document.getElementById('downloadSparkline');
        elements.uploadValue = document.getElementById('uploadSpeed');
        elements.uploadUnit = document.getElementById('uploadUnit');
        elements.uploadSparkline = document.getElementById('uploadSparkline');
        elements.latencyValue = document.getElementById('latencyValue');
        elements.jitterValue = document.getElementById('jitterValue');
        elements.packetLossValue = document.getElementById('packetLossValue');
        elements.measureTime = document.getElementById('testTimestamp');

        // Quality scores
        elements.streamingScore = document.getElementById('streamingGrade');
        elements.gamingScore = document.getElementById('gamingGrade');
        elements.videoChatScore = document.getElementById('videoChatGrade');

        // Server info
        elements.serverLocation = document.getElementById('serverLocation');
        elements.clientNetwork = document.getElementById('networkInfo');
        elements.clientIp = document.getElementById('ipAddress');
        elements.connectionType = document.getElementById('connectionType');
        elements.mapContainer = document.getElementById('mapContainer');

        // Latency sections
        elements.unloadedLatencyChart = document.getElementById('unloadedLatencyChart');
        elements.unloadedLatencyBoxPlot = document.getElementById('unloadedLatencyBoxPlot');
        elements.unloadedLatencyCount = document.getElementById('unloadedLatencyCount');
        elements.unloadedLatencySummary = document.getElementById('unloadedLatencySummary');
        elements.unloadedMin = document.getElementById('unloadedMin');
        elements.unloadedMedian = document.getElementById('unloadedMedian');
        elements.unloadedMax = document.getElementById('unloadedMax');
        elements.downloadLatencyChart = document.getElementById('downloadLatencyChart');
        elements.downloadLatencyBoxPlot = document.getElementById('downloadLatencyBoxPlot');
        elements.downloadLatencyCount = document.getElementById('downloadLatencyCount');
        elements.downloadLatencySummary = document.getElementById('downloadLatencySummary');
        elements.downloadLatencyTable = document.getElementById('downloadLatencyTable');
        elements.uploadLatencyChart = document.getElementById('uploadLatencyChart');
        elements.uploadLatencyBoxPlot = document.getElementById('uploadLatencyBoxPlot');
        elements.uploadLatencyCount = document.getElementById('uploadLatencyCount');
        elements.uploadLatencySummary = document.getElementById('uploadLatencySummary');
        elements.uploadLatencyTable = document.getElementById('uploadLatencyTable');

        // Packet loss
        elements.packetLossFill = document.getElementById('packetLossFill');
        elements.packetLossBadge = document.getElementById('packetLossBadge');
        elements.packetLossDetail = document.getElementById('packetLossDetail');
        elements.packetsReceived = document.getElementById('packetsReceived');
        elements.rttMin = document.getElementById('rttMin');
        elements.rttMedian = document.getElementById('rttMedian');
        elements.rttP90 = document.getElementById('rttP90');
        elements.rttJitter = document.getElementById('rttJitter');

        // Extended location
        elements.clientLocation = document.getElementById('clientLocation');
        elements.clientTimezone = document.getElementById('clientTimezone');
        elements.serverDistance = document.getElementById('serverDistance');

        // Loss pattern analysis
        elements.lossTypeBadge = document.getElementById('lossTypeBadge');
        elements.lossTimeline = document.getElementById('lossTimeline');
        elements.burstCount = document.getElementById('burstCount');
        elements.maxBurst = document.getElementById('maxBurst');
        elements.avgBurst = document.getElementById('avgBurst');

        // Data channel stats (simplified)
        elements.webrtcConnectionBadge = document.getElementById('webrtcConnectionBadge');
        elements.connectionPath = document.getElementById('connectionPath');
        elements.webrtcProtocol = document.getElementById('webrtcProtocol');
        elements.iceRtt = document.getElementById('iceRtt');

        // Bandwidth estimation
        elements.downloadTrend = document.getElementById('downloadTrend');
        elements.downloadPeak = document.getElementById('downloadPeak');
        elements.downloadSustained = document.getElementById('downloadSustained');
        elements.downloadVariability = document.getElementById('downloadVariability');
        elements.uploadTrend = document.getElementById('uploadTrend');
        elements.uploadPeak = document.getElementById('uploadPeak');
        elements.uploadSustained = document.getElementById('uploadSustained');
        elements.uploadVariability = document.getElementById('uploadVariability');

        // Network quality score
        elements.overallScore = document.getElementById('overallScore');
        elements.scoreGrade = document.getElementById('scoreGrade');
        elements.scoreDescription = document.getElementById('scoreDescription');
        elements.bandwidthBar = document.getElementById('bandwidthBar');
        elements.bandwidthScore = document.getElementById('bandwidthScore');
        elements.latencyBar = document.getElementById('latencyBar');
        elements.latencyScore = document.getElementById('latencyScore');
        elements.stabilityBar = document.getElementById('stabilityBar');
        elements.stabilityScore = document.getElementById('stabilityScore');
        elements.reliabilityBar = document.getElementById('reliabilityBar');
        elements.reliabilityScore = document.getElementById('reliabilityScore');

        // Test confidence
        elements.confidenceBadge = document.getElementById('confidenceBadge');
        elements.sampleCountIcon = document.getElementById('sampleCountIcon');
        elements.sampleCountDetail = document.getElementById('sampleCountDetail');
        elements.variabilityIcon = document.getElementById('variabilityIcon');
        elements.variabilityDetail = document.getElementById('variabilityDetail');
        elements.timingIcon = document.getElementById('timingIcon');
        elements.timingDetail = document.getElementById('timingDetail');
        elements.connectionIcon = document.getElementById('connectionIcon');
        elements.connectionDetail = document.getElementById('connectionDetail');
        elements.confidenceWarnings = document.getElementById('confidenceWarnings');

        // Test grids
        elements.downloadGrid = document.getElementById('downloadTestsGrid');
        elements.uploadGrid = document.getElementById('uploadTestsGrid');

        // Progress
        elements.progressContainer = document.getElementById('progressContainer');
        elements.progressFill = document.getElementById('progressFill');
        elements.progressStatus = document.getElementById('progressStatus');

        // Modal
        elements.learnMoreBtn = document.getElementById('learnMoreBtn');
        elements.learnMoreModal = document.getElementById('learnMoreModal');
        elements.modalClose = document.getElementById('modalClose');
        elements.toast = document.getElementById('toast');
    }

    /**
     * Setup event listeners
     */
    function setupEventListeners() {
        elements.startButton?.addEventListener('click', startTest);
        elements.pauseButton?.addEventListener('click', togglePause);
        elements.shareButton?.addEventListener('click', shareResults);
        elements.downloadButton?.addEventListener('click', downloadResults);
        elements.themeToggle?.addEventListener('click', toggleTheme);
        document.addEventListener('netspeed:copy-evidence', event => copyToClipboard(event.detail.json));
        document.addEventListener('netspeed:download-evidence', downloadResults);

        // Learn more modal
        document.querySelector('#aboutTest')?.addEventListener('click', () => openModal('learnMoreModal'));
        elements.learnMoreBtn?.addEventListener('click', () => openModal('learnMoreModal'));
        elements.modalClose?.addEventListener('click', closeModals);
        elements.learnMoreModal?.querySelector('.modal-backdrop')?.addEventListener('click', closeModals);

        // Escape key to close modal
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') closeModals();
        });

        // Setup box plot tooltips
        setupBoxPlotTooltips();
    }

    /**
     * Setup tooltips for box plot elements
     */
    function setupBoxPlotTooltips() {
        // Create tooltip element
        const tooltip = document.createElement('div');
        tooltip.className = 'boxplot-tooltip';
        tooltip.innerHTML = `
            <h4>Distribution Chart</h4>
            <ul>
                <li><strong>Thick bar:</strong> Middle 50% of values (25th-75th percentile)</li>
                <li><strong>Solid line:</strong> Median (middle value)</li>
                <li><strong>Dashed line:</strong> Average (mean)</li>
                <li><strong>Whiskers:</strong> Full range (min to max)</li>
                <li><strong>End caps:</strong> Minimum and maximum values</li>
            </ul>
        `;
        document.body.appendChild(tooltip);

        // Event delegation for box plot tooltips
        document.addEventListener('mouseenter', (e) => {
            const target = e.target.closest?.('[data-tooltip-target="boxplot"]');
            if (target) {
                const rect = target.getBoundingClientRect();
                tooltip.style.left = `${rect.left}px`;
                tooltip.style.top = `${rect.bottom + 8}px`;
                tooltip.classList.add('visible');
            }
        }, true);

        document.addEventListener('mouseleave', (e) => {
            const target = e.target.closest?.('[data-tooltip-target="boxplot"]');
            if (target) {
                tooltip.classList.remove('visible');
            }
        }, true);
    }

    /**
     * Setup theme based on user preference
     */
    function setupTheme() {
        const savedTheme = localStorage.getItem('theme');
        const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
        const theme = savedTheme || (document.body.dataset.interface === 'standard' || prefersDark ? 'dark' : 'light');

        document.documentElement.setAttribute('data-theme', theme);
        updateThemeIcon(theme);
    }

    /**
     * Toggle between light and dark themes
     */
    function toggleTheme() {
        const currentTheme = document.documentElement.getAttribute('data-theme');
        const newTheme = currentTheme === 'dark' ? 'light' : 'dark';

        document.documentElement.setAttribute('data-theme', newTheme);
        localStorage.setItem('theme', newTheme);
        updateThemeIcon(newTheme);
    }

    /**
     * Update theme toggle icon
     */
    function updateThemeIcon(theme) {
        if (elements.themeToggle) {
            const label = theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode';
            elements.themeToggle.title = label;
            elements.themeToggle.setAttribute('aria-label', label);
        }
        const icon = elements.themeToggle?.querySelector('.theme-icon');
        if (icon) {
            icon.textContent = theme === 'dark' ? 'Dark' : 'Light';
        }
    }

    /**
     * Show a toast notification
     */
    function showToast(message, duration = 4000) {
        if (!elements.toast) return;

        const messageEl = elements.toast.querySelector('.toast-message');
        if (messageEl) {
            messageEl.textContent = message;
        }

        elements.toast.classList.add('show');

        setTimeout(() => {
            elements.toast.classList.remove('show');
        }, duration);
    }

    /**
     * Load initial metadata and locations
     */
    async function loadInitialData() {
        try {
            const [meta, locations] = await Promise.all([
                SpeedTest.fetchMeta(),
                SpeedTest.fetchLocations()
            ]);

            state.meta = meta;
            state.locations = locations;

            updateServerInfo();
        } catch (err) {
            if (!state.meta && !state.isRunning) {
                elements.progressStatus.classList.add('offline');
                elements.serverLocation.textContent = 'Unavailable';
                elements.clientNetwork.textContent = 'Unavailable';
                elements.progressStatus.textContent = 'Could not reach the test server';
            }
            console.error('Failed to load initial data:', err);
        }
    }

    /**
     * Start the speed test
     */
    async function startTest() {
        if (state.isRunning) return;

        state.isRunning = true;
        elements.progressStatus.classList.remove('offline');
        state.isPaused = false;
        elements.pauseButton.textContent = 'Pause';
        state.testStartTime = Date.now();
        state.timingWarningShown = false;
        state.timingFallbackCount = 0;
        resetResults();
        updateUIState('running');

        SpeedTest.setCallbacks({
            onProgress: handleProgress,
            onStageChange: handleStageChange,
            onMetaReceived: handleMetaReceived,
            onDownloadProgress: handleDownloadProgress,
            onUploadProgress: handleUploadProgress,
            onWindowProgress(direction, mbps, completed, windows) {
                if (!state.isRunning || state.currentStage !== direction) return;
                updateHeroValue(direction, mbps);
                if (elements.progressFill) {
                    elements.progressFill.style.width = `${100 * (1 + completed) / (1 + windows)}%`;
                }
            },
            onLatencyProgress: handleLatencyProgress,
            onPacketLossProgress: handlePacketLossProgress,
            onComplete: handleComplete,
            onError: handleError,
            onTimingWarning: handleTimingWarning
        });

        let completed = false;
        try {
            await SpeedTest.start();
            completed = true;
        } catch (err) {
            if (err.name !== 'AbortError') {
                console.error('Speed test failed:', err);
                showError('Speed test failed. Please try again.');
            }
            state.evidence = { ...SpeedTest.getResults(), measurementEvents: state.measurementEvents, error: { name: err.name, message: err.message }, stageOutcomes: state.stageOutcomes };
            window.NetspeedEvidence?.setResults(state.evidence);
        }

        state.isRunning = false;
        updateUIState(completed ? 'complete' : 'failed');
    }

    /**
     * Toggle pause state
     */
    function togglePause() {
        if (!state.isRunning) return;

        state.isPaused = !state.isPaused;

        if (state.isPaused) {
            SpeedTest.pause();
            elements.pauseButton.textContent = 'Resume';
        } else {
            SpeedTest.resume();
            elements.pauseButton.textContent = 'Pause';
        }
    }

    /**
     * Retest
     */
    function retest() {
        if (state.isRunning) {
            SpeedTest.stop();
        }
        setTimeout(startTest, 100);
    }

    /**
     * Reset results display
     */
    function resetResults() {
        state.stageOutcomes = {};
        state.measurementEvents = [];
        state.downloadSamples = [];
        state.uploadSamples = [];
        state.latencySamples = [];
        state.summary = null;
        state.quality = null;
        state.packetLoss = null;
        state.networkScore = null;
        state.lossPattern = null;
        state.dataChannelStats = null;
        state.bandwidthEstimate = null;
        state.testConfidence = null;
        state.evidence = null;
        window.NetspeedEvidence?.setResults(null);

        // Reset displayed evidence along with the underlying measurement state.
        state.httpTransport = null;
        updateTransportEvidence(null);
        const ph = '<span class="placeholder" aria-label="Not measured">—</span>';
        for (const el of [elements.downloadValue, elements.uploadValue, elements.latencyValue, elements.jitterValue, elements.packetLossValue]) {
            el?.classList.remove('metric-unavailable', 'error');
        }
        if (elements.downloadValue) elements.downloadValue.innerHTML = ph;
        if (elements.uploadValue) elements.uploadValue.innerHTML = ph;
        if (elements.downloadUnit) elements.downloadUnit.textContent = 'Mbps';
        if (elements.uploadUnit) elements.uploadUnit.textContent = 'Mbps';
        if (elements.latencyValue) elements.latencyValue.innerHTML = ph;
        if (elements.jitterValue) elements.jitterValue.innerHTML = ph;
        if (elements.packetLossValue) elements.packetLossValue.innerHTML = ph;
        const packetLossUnit = document.getElementById('packetLossUnit');
        if (packetLossUnit) packetLossUnit.textContent = '%';

        // Clear sparklines
        if (elements.downloadSparkline) elements.downloadSparkline.innerHTML = '';
        if (elements.uploadSparkline) elements.uploadSparkline.innerHTML = '';

        // Reset quality scores
        ['streaming', 'gaming', 'videoChat'].forEach(type => {
            const el = elements[`${type}Score`];
            if (el) {
                el.className = 'quality-grade';
                const text = el.querySelector('.grade-text');
                if (text) text.innerHTML = ph;
            }
        });

        // Clear test grids
        if (elements.downloadGrid) elements.downloadGrid.innerHTML = '';
        if (elements.uploadGrid) elements.uploadGrid.innerHTML = '';

        // Clear latency charts
        ['unloaded', 'download', 'upload'].forEach(condition => {
            const chartEl = elements[`${condition}LatencyChart`];
            if (chartEl) chartEl.innerHTML = '';
            const plot = elements[`${condition}LatencyBoxPlot`];
            if (plot) plot.innerHTML = '';
            const summary = elements[`${condition}LatencySummary`];
            if (summary) summary.innerHTML = ph;
            const count = elements[`${condition}LatencyCount`];
            if (count) count.textContent = '0 samples';
        });
        for (const id of ['downloadRange', 'uploadRange', 'downloadSustained', 'uploadSustained',
            'downloadPeak', 'uploadPeak', 'downloadTrend', 'uploadTrend', 'downloadVariability',
            'uploadVariability', 'packetsReceived', 'rttMin', 'rttMedian', 'rttP90', 'rttJitter',
            'connectionPath', 'webrtcConnectionBadge', 'webrtcProtocol', 'iceRtt', 'burstCount',
            'maxBurst', 'avgBurst', 'lossTypeBadge', 'overallScore', 'scoreGrade', 'scoreDescription']) {
            const node = document.getElementById(id);
            if (node) node.textContent = '—';
        }
        for (const id of ['sampleCountDetail', 'variabilityDetail', 'timingDetail', 'connectionDetail', 'confidenceBadge']) {
            const node = document.getElementById(id);
            if (node) node.textContent = 'Not measured';
        }
        for (const id of ['sampleCountIcon', 'variabilityIcon', 'timingIcon', 'connectionIcon']) {
            const node = document.getElementById(id);
            if (node) node.className = 'confidence-icon';
        }
        if (elements.confidenceWarnings) elements.confidenceWarnings.innerHTML = '';
        if (elements.lossTimeline) elements.lossTimeline.innerHTML = '';
        if (elements.measureTime) elements.measureTime.textContent = 'Measuring…';
    }

    /**
     * Update UI state
     */
    function updateUIState(uiState) {
        document.body.dataset.runState = uiState;
        const isRunning = uiState === 'running';
        const isComplete = uiState === 'complete';
        const isFailed = uiState === 'failed';

        if (elements.startButton) {
            elements.startButton.disabled = isRunning;
            if (isRunning) {
                elements.startButton.querySelector('span').textContent = 'Running...';
            } else {
                elements.startButton.querySelector('span').textContent = isComplete ? 'Run again' : 'Run test';
            }
        }

        if (elements.pauseButton) {
            elements.pauseButton.disabled = !isRunning;
        }

        if (elements.shareButton) {
            const shareable = isComplete && Number.isFinite(state.summary?.packetLossPercent) &&
                Number.isFinite(state.summary?.latencyUnloadedMs) && Number.isFinite(state.summary?.jitterMs);
            elements.shareButton.disabled = !shareable;
            elements.shareButton.title = isComplete && !shareable
                ? 'A compact share link requires resolved latency and packet loss. Export JSON for the complete evidence.'
                : 'Share a compact result link';
        }

        if (elements.downloadButton) {
            elements.downloadButton.disabled = !state.evidence;
        }

        if (elements.progressContainer) {
            elements.progressContainer.classList.toggle('active', isRunning);
        }

        if (elements.progressStatus) {
            if (isFailed) {
                elements.progressStatus.textContent = 'Test failed';
            } else if (!isRunning && !isComplete) {
                elements.progressStatus.textContent = 'Ready to test';
            } else if (isComplete) {
                elements.progressStatus.textContent = 'Test complete';
            }
        }

        if (elements.progressFill && !isRunning && !isComplete && !isFailed) {
            elements.progressFill.style.width = '0%';
        }
    }

    const stageLabels = {
        meta: 'Handshake',
        latency: 'Idle latency',
        download: 'Download',
        upload: 'Upload',
        'loaded-latency': 'Load response',
        'packet-loss': 'Packet path',
        complete: 'Analysis'
    };

    function dispatchStageChange(change) {
        if (typeof document === 'undefined' || typeof CustomEvent !== 'function') return;
        document.dispatchEvent(new CustomEvent('netspeed:stagechange', {
            detail: { ...change }
        }));
    }

    /**
     * Preserve the measurement engine's structured outcome for each stage.
     * Presentation code consumes this state directly and never infers success
     * from human-readable status text.
     */
    function handleStageChange(change) {
        if (!change || !stageLabels[change.stage]) return;
        const normalized = { ...change };
        state.stageOutcomes[normalized.stage] = normalized;
        state.currentStage = normalized.stage;
        if (normalized.outcome !== 'pending' && !normalized.shared) {
            const event = recordMeasurementEvent('stage', { stage: normalized.stage, outcome: normalized.outcome, reason: normalized.reason });
            if (event) normalized.observedAt = event.observedAt;
        }

        if (elements.progressStatus) {
            const label = stageLabels[normalized.stage];
            if (normalized.outcome === 'running') {
                elements.progressStatus.textContent = normalized.stage === 'complete'
                    ? 'Analyzing results...'
                    : `${label} in progress...`;
            } else if (normalized.outcome === 'unavailable') {
                elements.progressStatus.textContent = `${label} unavailable`;
            } else if (normalized.outcome === 'failed') {
                elements.progressStatus.textContent = `${label} failed`;
            } else if (normalized.stage === 'complete' && normalized.outcome === 'succeeded') {
                elements.progressStatus.textContent = 'Test complete';
            }
        }

        dispatchStageChange(normalized);
    }

    function publishSharedStageOutcomes(results) {
        const loadedAvailable = Array.isArray(results.latencyDownload) && results.latencyDownload.length > 0 &&
            Array.isArray(results.latencyUpload) && results.latencyUpload.length > 0;
        const packetAvailable = Number.isFinite(results.packetLossPercent);
        const outcomes = {
            meta: 'succeeded',
            latency: Number.isFinite(results.latencyMs) ? 'succeeded' : 'unavailable',
            download: Number.isFinite(results.downloadMbps) && results.downloadMbps > 0 ? 'succeeded' : 'unavailable',
            upload: Number.isFinite(results.uploadMbps) && results.uploadMbps > 0 ? 'succeeded' : 'unavailable',
            'loaded-latency': loadedAvailable ? 'succeeded' : 'unavailable',
            'packet-loss': packetAvailable ? 'succeeded' : 'unavailable',
            complete: 'succeeded'
        };
        for (const [stage, outcome] of Object.entries(outcomes)) {
            handleStageChange({ stage, outcome, shared: true });
        }
    }

    /**
     * Handle progress updates
     */
    function handleProgress(stage, progress) {
        state.currentStage = stage;

        const progressLabels = {
            'meta': 'Loading metadata...',
            'latency': 'Measuring latency...',
            'warmup': 'Warming up connection...',
            'download': 'Testing download speed...',
            'upload': 'Testing upload speed...',
            'loaded-latency': 'Measuring loaded latency...',
            'packet-loss': 'Connecting to TURN…'
        };

        if (elements.progressText) {
            elements.progressText.textContent = progressLabels[stage] || 'Running tests...';
        }

        // Update the main status bar when the active operation changes.
        if (elements.progressStatus) {
            elements.progressStatus.textContent = progressLabels[stage] || 'Running tests...';
        }

        // A relay session has a fixed lifetime and a timed packet sequence.
        if (stage === 'packet-loss') elements.pauseButton.disabled = true;
        // Begin each timed stage with an empty bar.
        if (elements.progressFill && ['download', 'upload', 'packet-loss'].includes(stage)) {
            elements.progressFill.style.width = '0%';
        }
    }

    /**
     * Handle metadata received
     */
    function handleMetaReceived(meta, locations) {
        state.meta = meta;
        state.locations = locations;
        updateServerInfo();
    }

    /**
     * Handle download progress
     */
    function handleDownloadProgress(profile, run, totalRuns, sample, totalComplete, totalExpected, baselineWindows) {
        state.downloadSamples.push(sample);
        recordTransferEvent(sample);

        // Update hero value with latest reading
        const avgSpeed = sample.sampleKind === 'window' ? sample.mbps : calculateAverageSpeed(state.downloadSamples);
        updateHeroValue('download', avgSpeed);

        // Update sparkline
        updateDownloadSparkline();

        // Update test grid
        updateTestGrid('download', profile, run, totalRuns, sample);

        // Update progress
        updateProgress(totalComplete, totalExpected, 'download', baselineWindows);
    }

    /**
     * Handle upload progress
     */
    function handleUploadProgress(profile, run, totalRuns, sample, totalComplete, totalExpected, baselineWindows) {
        state.uploadSamples.push(sample);
        recordTransferEvent(sample);

        // Update hero value with latest reading
        const avgSpeed = sample.sampleKind === 'window' ? sample.mbps : calculateAverageSpeed(state.uploadSamples);
        updateHeroValue('upload', avgSpeed);

        // Update sparkline
        updateUploadSparkline();

        // Update test grid
        updateTestGrid('upload', profile, run, totalRuns, sample);

        // Update progress
        updateProgress(totalComplete, totalExpected, 'upload', baselineWindows);
    }

    /**
     * Handle latency progress
     */
    function handleLatencyProgress(condition, current, total, sample) {
        state.latencySamples.push(sample);
        if ((Number.isFinite(sample.rttMs) && sample.rttMs > 0) || sample.timingResolutionLimited) {
            recordMeasurementEvent('latency', { condition, rttMs: sample.rttMs, timingResolutionLimited: sample.timingResolutionLimited === true, transport: sample.probeTransport, connectionReused: sample.connectionReused, loadOverlapped: sample.loadOverlapped });
        }

        const conditionSamples = state.latencySamples.filter(s => s.condition === condition);
        const values = conditionSamples.filter(s => !s.timingResolutionLimited && Number.isFinite(s.rttMs)).map(s => s.rttMs);
        const sampleLabel = Number.isFinite(sample.rttMs) ? `${sample.rttMs.toFixed(1)} ms` : 'Below timer resolution';

        if (condition === 'unloaded') {
            // Update hero latency value
            const medianLatency = Charts.median(values);
            if (elements.latencyValue) {
                setReading(elements.latencyValue, values.length ? medianLatency.toFixed(1) : 'Below resolution');
            }

            // Update count badge
            if (elements.unloadedLatencyCount) {
                elements.unloadedLatencyCount.textContent = `${current}/${total}`;
            }

            // Update summary
            if (elements.unloadedLatencySummary && values.length > 0) {
                const min = Math.min(...values);
                const max = Math.max(...values);
                elements.unloadedLatencySummary.textContent = `${Charts.median(values).toFixed(1)} ms`;
            }

            // Update stats
            if (values.length > 0) {
                const min = Math.min(...values);
                const max = Math.max(...values);
                const median = Charts.median(values);
                if (elements.unloadedMin) elements.unloadedMin.textContent = `${min.toFixed(1)} ms`;
                if (elements.unloadedMedian) elements.unloadedMedian.textContent = `${median.toFixed(1)} ms`;
                if (elements.unloadedMax) elements.unloadedMax.textContent = `${max.toFixed(1)} ms`;

                // Update box plot - use fixed viewBox width (CSS handles responsiveness)
                if (elements.unloadedLatencyBoxPlot && values.length >= 2) {
                    Charts.boxPlot(elements.unloadedLatencyBoxPlot, values, {
                        width: 300,
                        height: 60,
                        barColor: 'var(--color-latency)',
                        unit: 'ms'
                    });
                }
            }
        } else if (condition === 'download') {
            // Update count badge
            if (elements.downloadLatencyCount) {
                elements.downloadLatencyCount.textContent = `${current}/5`;
            }

            // Update summary
            if (elements.downloadLatencySummary && values.length > 0) {
                const min = Math.min(...values);
                const max = Math.max(...values);
                elements.downloadLatencySummary.textContent = `${Charts.median(values).toFixed(1)} ms`;
            }

            // Update table
            if (elements.downloadLatencyTable) {
                const row = document.createElement('tr');
                row.innerHTML = `<td>${current}</td><td>${sampleLabel}</td>`;
                elements.downloadLatencyTable.appendChild(row);
            }

            // Update box plot - use fixed viewBox width (CSS handles responsiveness)
            if (elements.downloadLatencyBoxPlot && values.length >= 2) {
                Charts.boxPlot(elements.downloadLatencyBoxPlot, values, {
                    width: 300,
                    height: 60,
                    barColor: 'var(--color-download)',
                    unit: 'ms'
                });
            }
        } else if (condition === 'upload') {
            // Update count badge
            if (elements.uploadLatencyCount) {
                elements.uploadLatencyCount.textContent = `${current}/5`;
            }

            // Update summary
            if (elements.uploadLatencySummary && values.length > 0) {
                const min = Math.min(...values);
                const max = Math.max(...values);
                elements.uploadLatencySummary.textContent = `${Charts.median(values).toFixed(1)} ms`;
            }

            // Update table
            if (elements.uploadLatencyTable) {
                const row = document.createElement('tr');
                row.innerHTML = `<td>${current}</td><td>${sampleLabel}</td>`;
                elements.uploadLatencyTable.appendChild(row);
            }

            // Update box plot - use fixed viewBox width (CSS handles responsiveness)
            if (elements.uploadLatencyBoxPlot && values.length >= 2) {
                Charts.boxPlot(elements.uploadLatencyBoxPlot, values, {
                    width: 300,
                    height: 60,
                    barColor: 'var(--color-upload)',
                    unit: 'ms'
                });
            }
        }
    }

    /**
     * Handle packet loss progress
     * Note: During the test, acks are still arriving so we only show progress counts,
     * not the loss percentage (which would be misleadingly high)
     */
    function handlePacketLossProgress(sent, total, received) {
        // Use main progress bar for packet loss test
        if (elements.progressFill) {
            const percent = (sent / total) * 100;
            elements.progressFill.style.width = `${percent}%`;
        }

        // Update main status text with packet loss progress
        if (elements.progressStatus) {
            elements.progressStatus.textContent = sent === total
                ? 'Waiting for acknowledgements…'
                : `Testing packet delivery (${sent}/${total})`;
        }

        // Show progress as sent/total in badge
        if (elements.packetLossBadge) {
            elements.packetLossBadge.textContent = `${sent}/${total}`;
        }

        // Don't show loss percentage during test - it's misleading since acks are still arriving
        if (elements.packetLossDetail) {
            elements.packetLossDetail.textContent = 'Testing...';
        }

        if (elements.packetsReceived) {
            elements.packetsReceived.textContent = `Sent ${sent} of ${total} packets`;
        }
    }

    /**
     * Handle test completion
     */
    function handleComplete(results, summary, quality) {
        state.summary = summary;
        state.quality = quality;
        state.packetLoss = results.packetLoss;
        state.networkScore = results.networkQualityScore;
        state.lossPattern = results.lossPattern;
        state.dataChannelStats = results.dataChannelStats;
        state.bandwidthEstimate = results.bandwidthEstimate;
        state.testConfidence = results.testConfidence;
        state.httpTransport = results.httpTransport || null;
        updateTransportEvidence(state.httpTransport);
        state.evidence = { ...results, summary, quality, measurementEvents: state.measurementEvents, stageOutcomes: state.stageOutcomes };
        window.NetspeedEvidence?.setResults(state.evidence);

        // Update final hero values
        updateHeroValue('download', summary.downloadMbps);
        updateHeroValue('upload', summary.uploadMbps);

        if (elements.latencyValue) {
            setReading(elements.latencyValue, Number.isFinite(summary.latencyUnloadedMs) ? summary.latencyUnloadedMs.toFixed(1) : 'Not measured');
        }

        if (elements.jitterValue) {
            setReading(elements.jitterValue, Number.isFinite(summary.jitterMs) ? summary.jitterMs.toFixed(1) : 'Not measured');
        }

        if (elements.packetLossValue) {
            elements.packetLossValue.textContent = Number.isFinite(summary.packetLossPercent)
                ? summary.packetLossPercent.toFixed(2)
                : 'Not measured';
        }
        const packetLossUnit = document.getElementById('packetLossUnit');
        if (packetLossUnit) packetLossUnit.textContent = Number.isFinite(summary.packetLossPercent) ? '%' : '';

        // Update measure time
        if (elements.measureTime) {
            elements.measureTime.textContent = `Measured at ${formatTime(new Date())}`;
        }

        // Update quality scores
        updateQualityScores(quality);

        // Update packet loss details
        if (results.packetLoss) {
            updatePacketLossDetails(results.packetLoss);
        }

        // Update new enhanced metrics displays
        if (results.lossPattern) {
            updateLossPatternDisplay(results.lossPattern);
        }

        updateDataChannelStatsDisplay(results.dataChannelStats);

        if (results.bandwidthEstimate) {
            updateBandwidthEstimationDisplay(results.bandwidthEstimate);
        }

        if (results.networkQualityScore) {
            updateNetworkQualityScoreDisplay(results.networkQualityScore);
        }

        if (results.testConfidence) {
            updateTestConfidenceDisplay(results.testConfidence);
        }

        // Hide progress indicator
        if (elements.progressIndicator) {
            elements.progressIndicator.style.display = 'none';
        }
        updateDownloadSparkline(false);
        updateUploadSparkline(false);
    }

    /**
     * Handle errors
     */
    function handleError(type, profile, run, error) {
        console.error(`Error in ${type} test:`, profile, run, error);

        // Mark the relevant test as failed
        if (type === 'download' || type === 'upload') {
            const grid = elements[`${type}Grid`];
            if (grid) {
                const card = grid.querySelector(`[data-profile="${profile}"]`);
                if (card) {
                    card.classList.add('error');
                }
            }
        }
    }

    /**
     * Handle timing API warnings - show toast only after multiple fallbacks
     */
    function handleTimingWarning(type, message) {
        state.timingFallbackCount++;
        // Only show warning if we've had multiple fallbacks (not just initial timing hiccups)
        if (!state.timingWarningShown && state.timingFallbackCount >= 5) {
            state.timingWarningShown = true;
            showToast('Resource Timing API limited - some measurements using fallback timing', 5000);
        }
    }

    /**
     * Update server info display
     */
    function updateServerInfo() {
        if (!state.meta) return;

        // Find matching location
        const serverLocation = state.locations.find(l => l.iata === state.meta.colo);

        if (elements.serverLocation) {
            elements.serverLocation.textContent = serverLocation
                ? `${serverLocation.city}, ${serverLocation.region || serverLocation.cca2}`
                : state.meta.colo;
        }

        if (elements.clientNetwork) {
            // Handle unknown/local network gracefully
            if (state.meta.asOrganization && state.meta.asOrganization !== 'Unknown' && state.meta.asn > 0) {
                elements.clientNetwork.textContent = `${state.meta.asOrganization} (AS${state.meta.asn})`;
            } else if (state.meta.asn > 0) {
                elements.clientNetwork.textContent = `AS${state.meta.asn}`;
            } else {
                elements.clientNetwork.textContent = 'Local Network';
            }
        }

        if (elements.clientIp) {
            elements.clientIp.textContent = state.meta.clientIp;
        }

        if (elements.connectionType) {
            const isIPv6 = state.meta.clientIp.includes(':');
            elements.connectionType.textContent = isIPv6 ? 'IPv6' : 'IPv4';
        }

        // Extended location display
        if (elements.clientLocation) {
            const parts = [];
            if (state.meta.city && state.meta.city !== 'Unknown') parts.push(state.meta.city);
            if (state.meta.region && state.meta.region !== 'Unknown') parts.push(state.meta.region);
            if (state.meta.country) parts.push(state.meta.country);
            elements.clientLocation.textContent = parts.length > 0 ? parts.join(', ') : 'Unknown';
        }

        if (elements.clientTimezone) {
            elements.clientTimezone.textContent = state.meta.timezone || 'Unknown';
        }

        // Calculate and display distance to server
        if (elements.serverDistance && serverLocation &&
            serverLocation.lat != null && serverLocation.lon != null &&
            state.meta.latitude && state.meta.longitude) {
            const distance = haversineDistance(
                state.meta.latitude, state.meta.longitude,
                serverLocation.lat, serverLocation.lon
            );
            elements.serverDistance.textContent = `${Math.round(distance)} km`;
        }

        // Standard can measure without waiting for the optional map library.
        if (document.body.dataset.interface === 'standard' && serverLocation?.lat != null &&
            serverLocation.lon != null && typeof L === 'undefined' && !state.mapRequested) {
            state.mapRequested = true;
            const workspace = document.querySelector('#detailsWorkspace');
            const loadMap = () => {
                if (!workspace.open) return;
                workspace.removeEventListener('toggle', loadMap);
                const sheet = document.createElement('link');
                sheet.rel = 'stylesheet';
                sheet.href = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css';
                const script = document.createElement('script');
                script.src = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js';
                script.onload = updateServerInfo;
                script.onerror = () => { elements.mapContainer.textContent = 'Map unavailable.'; };
                document.head.append(sheet, script);
            };
            workspace.addEventListener('toggle', loadMap);
            loadMap();
        }

        // Only render map once (don't reset on each test start)
        if (elements.mapContainer && (typeof L !== 'undefined' || document.body.dataset.interface === 'phosphor') && serverLocation && (serverLocation.lat != null && serverLocation.lon != null) && !state.mapRendered) {
            const clientLat = state.meta.latitude;
            const clientLon = state.meta.longitude;
            const hasClientLocation = (clientLat != null && clientLon != null) && (clientLat !== 0 || clientLon !== 0);

            if (hasClientLocation) {
                renderMapWithBothLocations(
                    serverLocation.lat, serverLocation.lon, serverLocation.city,
                    clientLat, clientLon
                );
            } else {
                renderMap(serverLocation.lat, serverLocation.lon, serverLocation.city);
            }
            state.mapRendered = true;
        }
    }

    // The terminal uses the same location data without fetching map tiles.
    function terminalLocations(serverLat, serverLon, clientLat, clientLon) {
        const lines = [];
        for (const [name, lat, lon] of [['CLIENT', clientLat, clientLon], ['SERVER', serverLat, serverLon]]) {
            if (Number.isFinite(lat) && Number.isFinite(lon)) {
                lines.push(`${name}  ${lat.toFixed(3)}, ${lon.toFixed(3)}`);
            }
        }
        elements.mapContainer.textContent = lines.join('\n');
    }

    /**
     * Render map showing server location only (using Leaflet)
     */
    function renderMap(lat, lon, label) {
        if (!elements.mapContainer) return;
        if (document.body.dataset.interface === 'phosphor') return terminalLocations(lat, lon);
        if (typeof L === 'undefined') {
            elements.mapContainer.textContent = 'Map unavailable. Location details remain available above.';
            return;
        }
        // Clear container and create map div
        elements.mapContainer.innerHTML = '<div id="leaflet-map" style="width:100%;height:100%"></div>';

        const map = L.map('leaflet-map', {
            zoomControl: false,
            attributionControl: false
        }).setView([lat, lon], 8);

        // Add tile layer (dark theme compatible)
        L.tileLayer('https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png', {
            maxZoom: 19
        }).addTo(map);

        // Server marker (blue)
        const serverIcon = L.divIcon({
            className: 'map-marker server-marker',
            html: '<div class="marker-dot server"></div>',
            iconSize: [12, 12],
            iconAnchor: [6, 6]
        });

        L.marker([lat, lon], { icon: serverIcon })
            .bindTooltip(label, { permanent: false, direction: 'top' })
            .addTo(map);

        state.leafletMap = map;
    }

    /**
     * Render map showing both server and client locations (using Leaflet)
     */
    function renderMapWithBothLocations(serverLat, serverLon, serverLabel, clientLat, clientLon) {
        if (!elements.mapContainer) return;
        if (document.body.dataset.interface === 'phosphor') return terminalLocations(serverLat, serverLon, clientLat, clientLon);
        if (typeof L === 'undefined') {
            elements.mapContainer.textContent = 'Map unavailable. Location details remain available above.';
            return;
        }
        // Clear container and create map div
        elements.mapContainer.innerHTML = '<div id="leaflet-map" style="width:100%;height:100%"></div>';

        const map = L.map('leaflet-map', {
            zoomControl: false,
            attributionControl: false
        });

        // Add tile layer (dark theme compatible)
        L.tileLayer('https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png', {
            maxZoom: 19
        }).addTo(map);

        // Server marker (blue)
        const serverIcon = L.divIcon({
            className: 'map-marker server-marker',
            html: '<div class="marker-dot server"></div>',
            iconSize: [12, 12],
            iconAnchor: [6, 6]
        });

        // Client marker (green)
        const clientIcon = L.divIcon({
            className: 'map-marker client-marker',
            html: '<div class="marker-dot client"></div>',
            iconSize: [12, 12],
            iconAnchor: [6, 6]
        });

        const serverMarker = L.marker([serverLat, serverLon], { icon: serverIcon })
            .bindTooltip(`Server: ${serverLabel}`, { permanent: false, direction: 'top' })
            .addTo(map);

        const clientMarker = L.marker([clientLat, clientLon], { icon: clientIcon })
            .bindTooltip('You', { permanent: false, direction: 'top' })
            .addTo(map);

        // Fit bounds to show both markers with padding
        const bounds = L.latLngBounds([
            [serverLat, serverLon],
            [clientLat, clientLon]
        ]);
        // maxZoom 8 keeps view at ~1000+ sq miles minimum (avoids too tight zoom)
        map.fitBounds(bounds, { padding: [30, 30], maxZoom: 8 });

        // Draw a line between them
        const mapLinkColor = getComputedStyle(document.body)
            .getPropertyValue('--color-map-link')
            .trim() || '#80adf6';
        L.polyline([[clientLat, clientLon], [serverLat, serverLon]], {
            color: mapLinkColor,
            weight: 2,
            opacity: 0.6,
            dashArray: '5, 10'
        }).addTo(map);

        state.leafletMap = map;
    }

    /**
     * Update hero value with proper formatting
     */
    function updateHeroValue(type, value) {
        const valueEl = elements[`${type}Value`];
        const unitEl = elements[`${type}Unit`];

        if (!valueEl) return;

        if (!Number.isFinite(value)) {
            setReading(valueEl, 'Not measured');
            if (unitEl) unitEl.textContent = '';
        } else if (value >= 1000) {
            setReading(valueEl, (value / 1000).toFixed(2));
            if (unitEl) unitEl.textContent = 'Gbps';
        } else {
            setReading(valueEl, value.toFixed(1));
            if (unitEl) unitEl.textContent = 'Mbps';
        }
    }

    function setReading(element, text) {
        if (!element) return;
        const parts = /^(-?\d+)(\.\d+)$/.exec(text);
        element.classList.toggle('metric-unavailable', !parts);
        if (parts && document.body.dataset.interface === 'standard' && element.closest('.primary-metrics')) {
            const integer = document.createElement('span'); integer.textContent = parts[1];
            const fraction = document.createElement('span'); fraction.className = 'metric-fraction'; fraction.textContent = parts[2];
            element.replaceChildren(integer, fraction);
        } else element.textContent = text;
    }

    // These are client callback observations, not reconstructed server events.
    function recordMeasurementEvent(type, detail) {
        if (!state.isRunning) return null;
        const event = { type, observedAt: Date.now(), source: 'client-progress-callback', ...detail };
        state.measurementEvents.push(event);
        window.NetspeedEvidence?.appendEvent(event);
        return event;
    }

    function recordTransferEvent(sample) {
        if (sample.sampleKind === 'window') recordMeasurementEvent('window', {
            direction: sample.direction, windowIndex: sample.windowIndex ?? sample.runIndex,
            mbps: sample.mbps, bytes: sample.sizeBytes ?? sample.bytes,
            durationMs: sample.durationMs, concurrency: sample.concurrency, requestCount: sample.requestCount
        });
        window.NetspeedEvidence?.updateLive({
            meta: state.meta, startTime: state.testStartTime,
            throughputSamples: [...state.downloadSamples, ...state.uploadSamples],
            latencySamples: state.latencySamples,
            httpTransport: SpeedTest.getResults().httpTransport
        });
    }

    /**
     * Update download sparkline
     */
    function updateDownloadSparkline(animate = state.isRunning) {
        updateThroughputSparkline('download', animate);
    }

    /**
     * Update upload sparkline
     */
    function updateUploadSparkline(animate = state.isRunning) {
        updateThroughputSparkline('upload', animate);
    }

    function updateThroughputSparkline(direction, animate) {
        const container = elements[`${direction}Sparkline`];
        const all = state[`${direction}Samples`].filter(sample => Number.isFinite(sample.mbps));
        const windows = all.filter(sample => sample.sampleKind === 'window');
        const samples = windows.length ? windows : all;
        if (!container || !samples.length) return;
        const speeds = samples.map(sample => sample.mbps);
        Charts.sparkline(container, speeds, {
            width: container.clientWidth || 150,
            height: document.body.dataset.interface === 'alternate' ? 124 : 136,
            showAxes: true, strokeColor: 'var(--accent)', fillColor: 'var(--accent)',
            fillOpacity: document.body.dataset.interface === 'standard' ? .055 : 0,
            strokeWidth: 1.5, animate, samples, direction
        });
        const caption = container.closest('figure')?.querySelector('figcaption > span');
        if (caption) caption.textContent = `${windows.length ? 'Load windows' : 'Transfer samples'} · Mbps`;
        updateTransferRange(direction, speeds);
    }

    function updateTransferRange(direction, samples) {
        const node = document.getElementById(`${direction}Range`);
        const valid = samples.filter(Number.isFinite);
        if (node && valid.length) node.textContent = `${Math.min(...valid).toFixed(1)}–${Math.max(...valid).toFixed(1)} Mbps`;
    }

    function updateTransportEvidence(evidence) {
        const set = (id, text) => {
            const node = document.getElementById(id);
            if (node) node.textContent = text;
        };
        const latency = evidence?.latency;
        const selection = evidence?.selection;
        const checks = evidence?.responseVerifications;
        set('evidenceTransport', latency?.probeTransport || 'Not measured');
        set('evidenceReuse', latency ? `${latency.verifiedReusedSamples ?? 0} verified · ${latency.unobservableReuseSamples ?? 0} unobservable` : 'Not measured');
        set('evidenceDiscarded', latency ? `${latency.discardedColdAttempts ?? 0} cold · ${latency.discardedUnverifiableAttempts ?? 0} unverified · ${latency.webSocket?.timingResolutionLimitedMessages ?? 0} below resolution` : 'Not measured');
        set('evidenceFallback', latency ? (latency.fallbackUsed ? latency.fallbackReason || 'HTTP fallback used' : 'Not used') : 'Not measured');
        set('evidencePayload', selection ? `${selection.downloadPayload} / ${selection.downloadFraming}` : 'Not measured');
        set('evidenceVerification', checks ? `DL ${checks.download ?? 0} · UL ${checks.upload ?? 0} · RTT ${checks.latency ?? 0}` : 'Not measured');
    }

    /**
     * Update test grid cards
     */
    function updateTestGrid(type, profile, run, totalRuns, sample) {
        const grid = elements[`${type}Grid`];
        if (!grid) return;

        let card = grid.querySelector(`[data-profile="${profile}"]`);

        if (!card) {
            card = createTestCard(type, profile, totalRuns);
            grid.appendChild(card);
        }

        // Update run count
        const runCount = card.querySelector('.run-count');
        if (runCount) {
            runCount.textContent = `(${run}/${totalRuns})`;
        }

        // Update speed value
        const speedValue = card.querySelector('.test-speed');
        if (speedValue) {
            speedValue.textContent = `${sample.mbps.toFixed(1)} Mbps`;
        }

        // Get profile samples
        const profileSamples = (type === 'download' ? state.downloadSamples : state.uploadSamples)
            .filter(s => s.profile === profile)
            .map(s => s.mbps);

        // Update box plot - use fixed viewBox width (CSS handles responsiveness)
        const boxPlotContainer = card.querySelector('.test-box-plot');
        if (boxPlotContainer && profileSamples.length >= 2) {
            const stats = Charts.boxPlot(boxPlotContainer, profileSamples, {
                width: 300,
                height: 60,
                barColor: type === 'download' ? 'var(--color-download)' : 'var(--color-upload)',
                unit: 'Mbps'
            });

            // Update stats display
            const statsContainer = card.querySelector('.test-stats');
            if (statsContainer && stats) {
                statsContainer.innerHTML = `
                    <div class="stats-grid">
                        <span class="stat"><b>Min:</b> ${stats.min.toFixed(1)} Mbps</span>
                        <span class="stat"><b>Max:</b> ${stats.max.toFixed(1)} Mbps</span>
                        <span class="stat"><b>Avg:</b> ${stats.average.toFixed(1)} Mbps</span>
                        <span class="stat"><b>Median:</b> ${stats.median.toFixed(1)} Mbps</span>
                    </div>
                `;
            }
        }

        // Add to sparkline chart
        const chartContainer = card.querySelector('.test-chart');
        if (chartContainer && profileSamples.length > 0) {
            Charts.sparkline(chartContainer, profileSamples, {
                width: chartContainer.clientWidth || 150,
                height: 40,
                strokeColor: type === 'download' ? 'var(--color-download)' : 'var(--color-upload)'
            });
        }

        // Update table
        const tableBody = card.querySelector('.test-table tbody');
        if (tableBody) {
            const row = document.createElement('tr');
            row.innerHTML = `
                <td>${run}</td>
                <td>${sample.durationMs.toFixed(0)} ms</td>
                <td>${sample.mbps.toFixed(1)} Mbps</td>
            `;
            tableBody.appendChild(row);
        }
    }

    /**
     * Create a test card element
     */
    function createTestCard(type, profile, totalRuns) {
        const sizeLabel = formatProfileSize(profile);
        const card = document.createElement('details');
        card.className = 'test-card details-section';
        card.dataset.profile = profile;

        card.innerHTML = `
            <summary class="test-card-header">
                <div class="test-card-info">
                    <span class="test-card-title">${sizeLabel} ${type} test</span>
                    <span class="run-count">(0/${totalRuns})</span>
                </div>
                <span class="test-speed"><span class="placeholder"></span></span>
            </summary>
            <div class="test-card-chart">
                <div class="test-box-plot" data-tooltip-target="boxplot"></div>
            </div>
            <div class="test-evidence">
                <div class="test-stats"></div>
                <div class="test-chart-label">Speed over time</div>
                <div class="test-chart"></div>
                <table class="test-table">
                    <thead>
                        <tr>
                            <th>#</th>
                            <th>Duration</th>
                            <th>Speed</th>
                        </tr>
                    </thead>
                    <tbody></tbody>
                </table>
            </div>
        `;

        return card;
    }

    /**
     * Update latency table
     */
    function updateLatencyTable(condition, samples) {
        const tableEl = elements[`${condition}LatencyTable`];
        if (!tableEl) return;

        tableEl.innerHTML = `
            <table class="latency-table">
                <thead>
                    <tr>
                        <th>#</th>
                        <th>Ping</th>
                    </tr>
                </thead>
                <tbody>
                    ${samples.map((s, i) => `
                        <tr>
                            <td>${i + 1}</td>
                            <td>${Number.isFinite(s.rttMs) ? `${s.rttMs.toFixed(1)} ms` : 'Below timer resolution'}</td>
                        </tr>
                    `).join('')}
                </tbody>
            </table>
        `;
    }

    /**
     * Update accordion header text
     */
    function updateAccordionHeader(id, text) {
        const header = document.querySelector(`#${id} .accordion-header .run-count,
                                              [data-section="${id}"] .run-count`);
        if (header) {
            header.textContent = text;
        }
    }

    /**
     * Update quality scores display
     */
    function updateQualityScores(quality) {
        const gradeClass = {
            'Great': 'great',
            'Good': 'good',
            'Okay': 'okay',
            'Poor': 'poor',
            'Incomplete': 'incomplete'
        };

        const ph = '<span class="placeholder"></span>';

        // Video Streaming
        if (elements.streamingScore) {
            const grade = quality.videoStreaming;
            // Remove old grade classes and add new one
            elements.streamingScore.classList.remove('great', 'good', 'okay', 'poor', 'incomplete');
            if (gradeClass[grade]) elements.streamingScore.classList.add(gradeClass[grade]);
            const text = elements.streamingScore.querySelector('.grade-text');
            if (text) text.innerHTML = grade || ph;
        }

        // Gaming
        if (elements.gamingScore) {
            const grade = quality.gaming;
            elements.gamingScore.classList.remove('great', 'good', 'okay', 'poor', 'incomplete');
            if (gradeClass[grade]) elements.gamingScore.classList.add(gradeClass[grade]);
            const text = elements.gamingScore.querySelector('.grade-text');
            if (text) text.innerHTML = grade || ph;
        }

        // Video Chatting
        if (elements.videoChatScore) {
            const grade = quality.videoChatting;
            elements.videoChatScore.classList.remove('great', 'good', 'okay', 'poor', 'incomplete');
            if (gradeClass[grade]) elements.videoChatScore.classList.add(gradeClass[grade]);
            const text = elements.videoChatScore.querySelector('.grade-text');
            if (text) text.innerHTML = grade || ph;
        }
    }

    /**
     * Update packet loss details
     */
    function updatePacketLossDetails(packetLoss) {
        // Handle unavailable state (WebRTC failed)
        if (packetLoss.unavailable) {
            const errorMsg = `Unable to perform measurement: ${packetLoss.reason || 'Unknown error'}`;
            const naMarker = '<span class="na-marker">Not measured</span>';
            if (elements.packetLossValue) {
                elements.packetLossValue.innerHTML = naMarker;
                elements.packetLossValue.classList.add('error');
            }
            if (elements.packetLossBadge) {
                elements.packetLossBadge.textContent = 'Not measured';
            }
            if (elements.packetLossFill) {
                elements.packetLossFill.style.width = '0%';
            }
            if (elements.packetLossDetail) {
                elements.packetLossDetail.textContent = errorMsg;
            }
            if (elements.packetsReceived) {
                elements.packetsReceived.textContent = 'Not measured';
            }
            if (elements.rttMin) elements.rttMin.innerHTML = naMarker;
            if (elements.rttMedian) elements.rttMedian.innerHTML = naMarker;
            if (elements.rttP90) elements.rttP90.innerHTML = naMarker;
            if (elements.rttJitter) elements.rttJitter.innerHTML = naMarker;
            return;
        }

        // Clear error state if previously set
        if (elements.packetLossValue) {
            elements.packetLossValue.classList.remove('error');
        }

        const transactionLoss = Number(packetLoss.transactionLossPercent ?? packetLoss.lossPercent);
        const forwardLoss = packetLoss.forwardLossPercent === null || packetLoss.forwardLossPercent === undefined
            ? null
            : Number(packetLoss.forwardLossPercent);
        const reverseLoss = packetLoss.reverseAcknowledgementLossPercent === null ||
            packetLoss.reverseAcknowledgementLossPercent === undefined
            ? null
            : Number(packetLoss.reverseAcknowledgementLossPercent);
        const acknowledged = Number(packetLoss.acknowledgementsReceived ?? packetLoss.received) || 0;
        const sent = Number(packetLoss.sent) || 0;

        // The headline is round-trip transaction loss. Directional values are
        // shown separately so a missing acknowledgement is not mislabeled as
        // forward-path packet loss.
        if (elements.packetLossBadge) {
            elements.packetLossBadge.textContent = `${acknowledged}/${sent}`;
        }

        if (elements.packetLossFill) {
            const successPercent = sent > 0 ? (acknowledged / sent) * 100 : 0;
            elements.packetLossFill.style.width = `${successPercent}%`;
        }

        if (elements.packetLossDetail) {
            const parts = [Number.isFinite(transactionLoss)
                ? `Transaction ${transactionLoss.toFixed(2)}%`
                : 'Transaction N/A'];
            if (Number.isFinite(forwardLoss)) parts.push(`forward ${forwardLoss.toFixed(2)}%`);
            if (Number.isFinite(reverseLoss)) parts.push(`reverse ACK ${reverseLoss.toFixed(2)}%`);
            elements.packetLossDetail.textContent = parts.join(' · ');
        }

        if (elements.packetsReceived) {
            const forwardReceived = Number(packetLoss.forwardReceived);
            elements.packetsReceived.textContent = Number.isFinite(forwardReceived)
                ? `${forwardReceived}/${sent} probes reached server; ${acknowledged} ACKs returned`
                : `${acknowledged} / ${sent} transactions acknowledged`;
        }

        // Update RTT stats
        if (elements.rttMin) {
            elements.rttMin.textContent = `${packetLoss.rttStatsMs.min.toFixed(1)} ms`;
        }
        if (elements.rttMedian) {
            elements.rttMedian.textContent = `${packetLoss.rttStatsMs.median.toFixed(1)} ms`;
        }
        if (elements.rttP90) {
            elements.rttP90.textContent = `${packetLoss.rttStatsMs.p90.toFixed(1)} ms`;
        }
        if (elements.rttJitter) {
            elements.rttJitter.textContent = `${packetLoss.jitterMs.toFixed(1)} ms`;
        }
    }

    /**
     * Update progress indicator
     */
    function updateProgress(current, total, direction, baselineWindows) {
        if (elements.progressFill) {
            // Calibration occupies one segment, followed by one per window.
            const fraction = baselineWindows
                ? (current / total) / (1 + baselineWindows)
                : (current + 1) / (total + 1);
            elements.progressFill.style.width = `${100 * fraction}%`;
        }

        if (elements.progressStatus) {
            const directionLabel = direction === 'download' ? 'download' : 'upload';
            elements.progressStatus.textContent = `Testing ${directionLabel}... (${current}/${total})`;
        }
    }

    /**
     * Calculate average speed from samples
     */
    function calculateAverageSpeed(samples) {
        if (samples.length === 0) return 0;
        const speeds = samples.map(s => s.mbps);
        return speeds.reduce((a, b) => a + b, 0) / speeds.length;
    }

    /**
     * Format profile size for display
     */
    function formatProfileSize(profile) {
        const sizes = {
            '100kB': '100 kB',
            '1MB': '1 MB',
            '10MB': '10 MB',
            '25MB': '25 MB',
            '50MB': '50 MB',
            '100MB': '100 MB'
        };
        return sizes[profile] || profile;
    }

    /**
     * Format time for display
     */
    function formatTime(date) {
        return date.toLocaleTimeString('en-US', {
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit'
        });
    }

    /**
     * Encode results into a compact URL-safe string
     * Format: {packed}-{dl}-{ul}-{latU}-{latD}-{latL}-{lossDist}[-{server}]
     * Uses delta encoding for all arrays, packs enums into single values
     */
    function encodeResultsForURL() {
        if (!state.summary) return null;

        // Pack quality grades: each 0-4, packed as qs*25 + qg*5 + qv
        let q = 0;
        if (state.quality) {
            q = encodeGrade(state.quality.videoStreaming) * 25 +
                encodeGrade(state.quality.gaming) * 5 +
                encodeGrade(state.quality.videoChatting);
        }

        // Pack small enums into single value
        // Ranges: ulTrend(3) * dlTrend(3) * conf(3) * lossType(4) * proto(2) * connType(5) * q(125)
        // Multipliers: dlTrend=3, conf=9, lossType=27, proto=108, connType=216, q=1080
        const dc = state.dataChannelStats;
        const lp = state.lossPattern;
        const bw = state.bandwidthEstimate;
        const tc = state.testConfidence;
        const ns = state.networkScore;

        const connTypes = { 'host': 0, 'srflx': 1, 'prflx': 2, 'relay': 3, 'unknown': 4 };
        const lossTypes = { 'none': 0, 'random': 1, 'burst': 2, 'tail': 3 };
        const confLevels = { 'high': 0, 'medium': 1, 'low': 2 };
        const trendMap = { 'stable': 0, 'improving': 1, 'degrading': 2 };

        const connType = connTypes[dc?.connectionType] ?? 4;
        const proto = dc?.protocol?.toLowerCase() === 'tcp' ? 1 : 0;
        // Default to 'random' if there's packet loss but lossPattern wasn't set
        let lossType = lossTypes[lp?.type] ?? 0;
        if (lossType === 0 && state.packetLoss?.lossPercent > 0.5) {
            lossType = 1; // 'random' - we know there was loss but pattern unknown
        }
        const conf = confLevels[tc?.overall] ?? 2;
        const dlTrend = trendMap[bw?.downloadTrend] ?? 0;
        const ulTrend = trendMap[bw?.uploadTrend] ?? 0;

        // Pack: q*1080 + connType*216 + proto*108 + lossType*27 + conf*9 + dlTrend*3 + ulTrend
        // Max: 124*1080 + 4*216 + 1*108 + 3*27 + 2*9 + 2*3 + 2 = 134999 (fits in 4 base36 chars)
        const flags = q * 1080 + connType * 216 + proto * 108 + lossType * 27 + conf * 9 + dlTrend * 3 + ulTrend;

        // All values to encode (delta-encoded as one array)
        const serverLoc = state.locations?.find(l => l.iata === state.meta?.colo);
        const pl = state.packetLoss;

        // Shared-result URLs require a complete metric set. Do not encode an
        // unavailable packet-loss measurement as a misleading zero.
        if (!Number.isFinite(state.summary?.packetLossPercent)) {
            return null;
        }
        if (!Number.isFinite(state.summary.latencyUnloadedMs) || !Number.isFinite(state.summary.jitterMs)) return null;

        const values = [
            Math.round(state.summary.downloadMbps * 10),
            Math.round(state.summary.uploadMbps * 10),
            Math.round(state.summary.latencyUnloadedMs * 10),
            Math.round(state.summary.jitterMs * 10),
            Math.round(state.summary.packetLossPercent * 100),
            ns?.overall || 0,
            // Timestamp as offset from 2024-01-01 in minutes (saves chars)
            Math.floor((Date.now() / 1000 - 1704067200) / 60),
            flags,
            // Packet loss stats
            pl?.sent || 0,
            pl?.received || 0,
            Math.round((pl?.rttStatsMs?.min || 0) * 10),
            Math.round((pl?.rttStatsMs?.median || 0) * 10),
            Math.round((pl?.rttStatsMs?.p90 || 0) * 10),
            Math.round((pl?.jitterMs || 0) * 10),
            // Geo (signed, handled specially)
            Math.round((state.meta?.latitude || 0) * 1000),
            Math.round((state.meta?.longitude || 0) * 1000),
            Math.round((serverLoc?.lat || 0) * 1000),
            Math.round((serverLoc?.lon || 0) * 1000),
            // Extended metrics
            Math.round((dc?.currentRoundTripTime || 0) * 10),
            lp?.burstCount || 0,
            Math.round((lp?.maxBurstLength || 0) * 10),
            Math.round((lp?.avgBurstLength || 0) * 10),
            Math.round((bw?.downloadPeakMbps || 0) * 10),
            Math.round((bw?.uploadPeakMbps || 0) * 10),
            Math.round((bw?.downloadSustainedMbps || 0) * 10),
            Math.round((bw?.uploadSustainedMbps || 0) * 10),
            Math.round((bw?.downloadVariability || 0) * 100),
            Math.round((bw?.uploadVariability || 0) * 100),
            // Network score components
            ns?.components?.bandwidth || 0,
            ns?.components?.latency || 0,
            ns?.components?.stability || 0,
            ns?.components?.reliability || 0
        ];

        // Encode fixed values with signed support
        const packed = encodeValueArray(values);

        // Sample arrays with delta encoding (all samples)
        const dl = encodeSamplesDelta(state.downloadSamples.map(s => s.mbps));
        const ul = encodeSamplesDelta(state.uploadSamples.map(s => s.mbps));
        const validLatency = state.latencySamples.filter(s => !s.timingResolutionLimited && Number.isFinite(s.rttMs));
        const latU = encodeSamplesDelta(validLatency.filter(s => s.condition === 'unloaded').map(s => s.rttMs));
        const latD = encodeSamplesDelta(validLatency.filter(s => s.condition === 'download').map(s => s.rttMs));
        const latL = encodeSamplesDelta(validLatency.filter(s => s.condition === 'upload').map(s => s.rttMs));

        // Loss distribution (10 segments) with delta encoding
        const lossDist = encodeSamplesDelta(lp?.lossDistribution || []);

        // Build with - separator (URL-safe, no encoding needed)
        const parts = [packed, dl, ul, latU, latD, latL, lossDist];

        // Add server city if available
        if (state.meta?.server?.city) {
            parts.push(encodeURIComponent(state.meta.server.city));
        }

        return parts.join('-');
    }

    /**
     * Encode array of values with compact representation (supports signed)
     * Format: first value base36 + '.', then deltas using compact encoding
     * Large deltas use '_' + base36 + '.' terminator to avoid ambiguity
     */
    function encodeValueArray(values) {
        if (!values || values.length === 0) return '';

        // First value with terminator (prevents ambiguity with following deltas)
        let result = encodeSignedInt(values[0]) + '.';
        for (let i = 1; i < values.length; i++) {
            const delta = values[i] - values[i - 1];
            if (delta === 0) {
                result += '0';
            } else if (delta >= 1 && delta <= 26) {
                result += String.fromCharCode(96 + delta); // a-z for 1-26
            } else if (delta >= -26 && delta <= -1) {
                result += String.fromCharCode(64 - delta); // A-Z for -1 to -26
            } else {
                // Large delta with terminator to prevent ambiguity
                result += '_' + encodeSignedInt(delta) + '.';
            }
        }
        return result;
    }

    /**
     * Decode array of values with compact representation
     * Format: first value + '.', then deltas (large deltas use '_' + value + '.')
     */
    function decodeValueArray(encoded, count) {
        if (!encoded || encoded === '') return new Array(count).fill(0);

        // Parse first value (ends at '.' terminator)
        let i = 0;
        let firstEnd = 0;
        if (encoded[0] === 'n') {
            firstEnd = 1;
        }
        // Read until '.' terminator or non-base36 char
        while (firstEnd < encoded.length && /[0-9a-z]/.test(encoded[firstEnd])) firstEnd++;

        let prev = decodeSignedInt(encoded.slice(0, firstEnd));
        const result = [prev];
        i = firstEnd;
        // Skip '.' terminator if present
        if (encoded[i] === '.') i++;

        while (i < encoded.length && result.length < count) {
            const c = encoded[i];
            if (c === '.') {
                // Skip terminators
                i++;
            } else if (c === '0') {
                result.push(prev);
                i++;
            } else if (c >= 'a' && c <= 'z') {
                prev += c.charCodeAt(0) - 96;
                result.push(prev);
                i++;
            } else if (c >= 'A' && c <= 'Z') {
                prev -= c.charCodeAt(0) - 64;
                result.push(prev);
                i++;
            } else if (c === '_') {
                i++;
                let deltaEnd = i;
                if (encoded[i] === 'n') deltaEnd++;
                // Read until '.' terminator or non-base36 char
                while (deltaEnd < encoded.length && /[0-9a-z]/.test(encoded[deltaEnd])) deltaEnd++;
                const delta = decodeSignedInt(encoded.slice(i, deltaEnd));
                prev += delta;
                result.push(prev);
                i = deltaEnd;
                // Skip '.' terminator if present
                if (encoded[i] === '.') i++;
            } else {
                i++;
            }
        }

        // Pad with zeros if needed
        while (result.length < count) result.push(0);
        return result;
    }

    /**
     * Encode signed integer to base36 (prefix 'n' for negative)
     */
    function encodeSignedInt(v) {
        if (v < 0) return 'n' + Math.abs(v).toString(36);
        return v.toString(36);
    }

    /**
     * Decode signed integer from base36
     */
    function decodeSignedInt(s) {
        if (s.startsWith('n')) return -parseInt(s.slice(1), 36);
        return parseInt(s, 36);
    }

    /**
     * Encode samples with compact delta + run-length compression
     * Format: first.deltas where deltas use: a-z=1-26, A-Z=-1to-26, 0=0, ~{n}.=n zeros, _{base36}.=large
     */
    function encodeSamplesDelta(values) {
        if (!values || values.length === 0) return '';

        const samples = values;

        // Delta encode with compact representation
        const scaled = samples.map(v => Math.round(v * 10));
        let result = scaled[0].toString(36) + '.';  // Terminator after first value

        let i = 1;
        while (i < scaled.length) {
            const delta = scaled[i] - scaled[i - 1];

            // Count consecutive zeros for run-length encoding
            if (delta === 0) {
                let zeroCount = 0;
                while (i < scaled.length && scaled[i] - scaled[i - 1] === 0) {
                    zeroCount++;
                    i++;
                }
                // Use ~ for RLE with terminator
                result += zeroCount === 1 ? '0' : '~' + zeroCount.toString(36) + '.';
            } else if (delta >= 1 && delta <= 26) {
                result += String.fromCharCode(96 + delta); // a-z for 1-26
                i++;
            } else if (delta >= -26 && delta <= -1) {
                result += String.fromCharCode(64 - delta); // A-Z for -1 to -26
                i++;
            } else {
                result += '_' + encodeSignedInt(delta) + '.'; // larger deltas with terminator
                i++;
            }
        }
        return result;
    }

    /**
     * Decode compact delta-encoded samples
     * Format: first. then deltas (large use _val., RLE uses ~count.)
     */
    function decodeSamplesDelta(encoded) {
        if (!encoded || encoded === '') return [];

        // Extract first base36 value (lowercase only - uppercase A-Z are negative deltas)
        const firstMatch = encoded.match(/^[0-9a-z]+/);
        if (!firstMatch) return [];

        let prev = parseInt(firstMatch[0], 36);
        const result = [prev / 10];
        let i = firstMatch[0].length;
        // Skip '.' terminator if present
        if (encoded[i] === '.') i++;

        while (i < encoded.length) {
            const c = encoded[i];
            if (c === '.') {
                // Skip terminators
                i++;
            } else if (c === '0') {
                result.push(prev / 10); // delta 0
                i++;
            } else if (c === '~') {
                // Run of zeros: ~ followed by count then '.'
                i++;
                let countStr = '';
                while (i < encoded.length && /[0-9a-z]/.test(encoded[i])) {
                    countStr += encoded[i];
                    i++;
                }
                // Skip '.' terminator if present
                if (encoded[i] === '.') i++;
                const count = parseInt(countStr, 36);
                for (let j = 0; j < count; j++) result.push(prev / 10);
            } else if (c >= 'a' && c <= 'z') {
                prev += c.charCodeAt(0) - 96; // 1-26
                result.push(prev / 10);
                i++;
            } else if (c >= 'A' && c <= 'Z') {
                prev -= c.charCodeAt(0) - 64; // -1 to -26
                result.push(prev / 10);
                i++;
            } else if (c === '_') {
                // Large delta: _ followed by value then '.'
                i++;
                let deltaStr = '';
                if (encoded[i] === 'n') {
                    deltaStr += 'n';
                    i++;
                }
                while (i < encoded.length && /[0-9a-z]/.test(encoded[i])) {
                    deltaStr += encoded[i];
                    i++;
                }
                // Skip '.' terminator if present
                if (encoded[i] === '.') i++;
                prev += decodeSignedInt(deltaStr);
                result.push(prev / 10);
            } else {
                i++; // skip unknown
            }
        }
        return result;
    }

    /**
     * Decode results from URL parameter
     * Format: {packed}-{dl}-{ul}-{latU}-{latD}-{latL}-{lossDist}[-{server}]
     */
    function decodeResultsFromURL(encoded) {
        try {
            const sections = encoded.split('-');
            if (sections.length < 7) return null;

            // Decode packed values array (32 values)
            const v = decodeValueArray(sections[0], 32);

            // Extract values
            const d = v[0] / 10;  // downloadMbps
            const u = v[1] / 10;  // uploadMbps
            const l = v[2] / 10;  // latencyMs
            const j = v[3] / 10;  // jitterMs
            const p = v[4] / 100; // packetLossPercent
            const netScore = v[5]; // networkScore
            const t = (v[6] * 60 + 1704067200) * 1000; // timestamp (from 2024-01-01 offset in minutes)
            const flags = v[7];   // packed enums

            // Unpack flags: q*1080 + connType*216 + proto*108 + lossType*27 + conf*9 + dlTrend*3 + ulTrend
            const q = Math.floor(flags / 1080);
            const rem1 = flags % 1080;
            const connType = Math.floor(rem1 / 216);
            const rem2 = rem1 % 216;
            const proto = Math.floor(rem2 / 108);
            const rem3 = rem2 % 108;
            const lossType = Math.floor(rem3 / 27);
            const rem4 = rem3 % 27;
            const conf = Math.floor(rem4 / 9);
            const rem5 = rem4 % 9;
            const dlTrend = Math.floor(rem5 / 3);
            const ulTrend = rem5 % 3;

            // Unpack quality grades
            const qs = Math.floor(q / 25);
            const qg = Math.floor((q % 25) / 5);
            const qv = q % 5;

            // Packet loss stats
            const packetLoss = {
                sent: v[8],
                received: v[9],
                rttMin: v[10] / 10,
                rttMedian: v[11] / 10,
                rttP90: v[12] / 10,
                rttJitter: v[13] / 10
            };
            packetLoss.lossPercent = packetLoss.sent > 0
                ? ((packetLoss.sent - packetLoss.received) / packetLoss.sent) * 100
                : 0;

            // Geo coords
            const coords = {
                clientLat: v[14] / 1000,
                clientLon: v[15] / 1000,
                serverLat: v[16] / 1000,
                serverLon: v[17] / 1000
            };

            // Data channel stats
            const connTypes = ['host', 'srflx', 'prflx', 'relay', 'unknown'];
            const dataChannelStats = {
                connectionType: connTypes[connType] || 'unknown',
                protocol: proto === 1 ? 'tcp' : 'udp',
                currentRoundTripTime: v[18] / 10
            };

            // Loss pattern
            const lossTypes = ['none', 'random', 'burst', 'tail'];
            // If there was actual packet loss but encoded type says 'none', default to 'random'
            // This handles cases where lossPattern wasn't set when URL was encoded
            let resolvedLossType = lossTypes[lossType] || 'none';
            if (resolvedLossType === 'none' && packetLoss.lossPercent > 0.5) {
                resolvedLossType = 'random';
            }
            const lossPattern = {
                type: resolvedLossType,
                burstCount: v[19],
                maxBurstLength: v[20] / 10,
                avgBurstLength: v[21] / 10,
                lossDistribution: []
            };

            // Bandwidth estimate
            const trends = ['stable', 'improving', 'degrading'];
            const bandwidthEstimate = {
                downloadTrend: trends[dlTrend] || 'stable',
                uploadTrend: trends[ulTrend] || 'stable',
                downloadPeakMbps: v[22] / 10,
                uploadPeakMbps: v[23] / 10,
                downloadSustainedMbps: v[24] / 10,
                uploadSustainedMbps: v[25] / 10,
                downloadVariability: v[26] / 100,
                uploadVariability: v[27] / 100
            };

            // Network score components
            const networkScoreComponents = {
                bandwidth: v[28],
                latency: v[29],
                stability: v[30],
                reliability: v[31]
            };

            // Test confidence
            const confLevels = ['high', 'medium', 'low'];
            const testConfidence = {
                overall: confLevels[conf] || 'low'
            };

            // Decode delta-encoded sample arrays
            const downloadSamples = decodeSamplesDelta(sections[1]);
            const uploadSamples = decodeSamplesDelta(sections[2]);
            const latencyUnloaded = decodeSamplesDelta(sections[3]);
            const latencyDownload = decodeSamplesDelta(sections[4]);
            const latencyUpload = decodeSamplesDelta(sections[5]);

            // Loss distribution
            lossPattern.lossDistribution = decodeSamplesDelta(sections[6]);

            // Server city (if present)
            let server = null;
            if (sections.length > 7) {
                try {
                    server = decodeURIComponent(sections.slice(7).join('-'));
                } catch (e) {
                    server = sections.slice(7).join('-');
                }
            }

            // Compute latency medians from samples
            const latencyDownloadMs = latencyDownload.length > 0 ? Charts.median(latencyDownload) : 0;
            const latencyUploadMs = latencyUpload.length > 0 ? Charts.median(latencyUpload) : 0;

            return {
                downloadMbps: d,
                uploadMbps: u,
                latencyMs: l,
                latencyDownloadMs: latencyDownloadMs,
                latencyUploadMs: latencyUploadMs,
                jitterMs: j,
                packetLossPercent: p,
                networkScore: netScore,
                networkScoreComponents: networkScoreComponents,
                timestamp: t,
                server: server,
                packetLoss: packetLoss,
                coords: coords,
                quality: {
                    videoStreaming: decodeGrade(qs),
                    gaming: decodeGrade(qg),
                    videoChatting: decodeGrade(qv)
                },
                downloadSamples: downloadSamples,
                uploadSamples: uploadSamples,
                latencyUnloaded: latencyUnloaded,
                latencyDownload: latencyDownload,
                latencyUpload: latencyUpload,
                dataChannelStats: dataChannelStats,
                lossPattern: lossPattern,
                bandwidthEstimate: bandwidthEstimate,
                testConfidence: testConfidence
            };
        } catch (e) {
            console.error('Failed to decode shared results:', e);
            return null;
        }
    }

    /**
     * Encode grade to numeric code (4=Great, 3=Good, 2=Okay, 1=Poor)
     */
    function encodeGrade(grade) {
        const codes = { 'Great': 4, 'Good': 3, 'Okay': 2, 'Poor': 1 };
        return codes[grade] || 0;
    }

    /**
     * Decode numeric grade code to full word
     */
    function decodeGrade(code) {
        const grades = { 4: 'Great', 3: 'Good', 2: 'Okay', 1: 'Poor' };
        return grades[code] || 'N/A';
    }

    /**
     * Check URL for shared results and display them
     */
    function checkForSharedResults() {
        const params = new URLSearchParams(window.location.search);
        const encoded = params.get('r');

        if (!encoded) {
            return false;
        }

        const results = decodeResultsFromURL(encoded);
        if (!results) {
            return false;
        }

        // Display shared results
        displaySharedResults(results);
        return true;
    }

    /**
     * Display shared results in read-only mode
     */
    function displaySharedResults(results) {
        document.body.dataset.runState = 'shared';
        elements.clientNetwork.textContent = 'Not recorded';
        elements.serverLocation.textContent = 'Not recorded';
        updateHeroValue('download', results.downloadMbps);
        updateHeroValue('upload', results.uploadMbps);
        if (elements.latencyValue) {
            setReading(elements.latencyValue, results.latencyMs.toFixed(1));
        }
        if (elements.jitterValue) {
            elements.jitterValue.textContent = results.jitterMs.toFixed(1);
        }
        if (elements.packetLossValue) {
            elements.packetLossValue.textContent = results.packetLossPercent.toFixed(2);
        }

        // Render sparklines if sample data available
        if (results.downloadSamples?.length >= 2 && elements.downloadSparkline) {
            const width = elements.downloadSparkline.clientWidth || 150;
            Charts.sparkline(elements.downloadSparkline, results.downloadSamples, {
                width, height: 136, showAxes: true,
                strokeColor: 'var(--color-download)',
                fillColor: 'var(--color-download)',
                fillOpacity: 0.055, strokeWidth: 1.5, dotRadius: 0, animate: false
            });
            updateTransferRange('download', results.downloadSamples);
        }

        if (results.uploadSamples?.length >= 2 && elements.uploadSparkline) {
            const width = elements.uploadSparkline.clientWidth || 150;
            Charts.sparkline(elements.uploadSparkline, results.uploadSamples, {
                width, height: 136, showAxes: true,
                strokeColor: 'var(--color-upload)',
                fillColor: 'var(--color-upload)',
                fillOpacity: 0.055, strokeWidth: 1.5, dotRadius: 0, animate: false
            });
            updateTransferRange('upload', results.uploadSamples);
        }

        // Render unloaded latency box plot
        if (results.latencyUnloaded?.length >= 2) {
            if (elements.unloadedLatencyBoxPlot) {
                Charts.boxPlot(elements.unloadedLatencyBoxPlot, results.latencyUnloaded, {
                    width: 300, height: 60,
                    barColor: 'var(--color-latency)', unit: 'ms'
                });
            }
            const min = Math.min(...results.latencyUnloaded);
            const max = Math.max(...results.latencyUnloaded);
            const med = Charts.median(results.latencyUnloaded);
            if (elements.unloadedMin) elements.unloadedMin.textContent = `${min.toFixed(1)} ms`;
            if (elements.unloadedMedian) elements.unloadedMedian.textContent = `${med.toFixed(1)} ms`;
            if (elements.unloadedMax) elements.unloadedMax.textContent = `${max.toFixed(1)} ms`;
            if (elements.unloadedLatencyCount) elements.unloadedLatencyCount.textContent = results.latencyUnloaded.length;
            if (elements.unloadedLatencySummary) {
                elements.unloadedLatencySummary.textContent = `${min.toFixed(1)} - ${max.toFixed(1)} ms`;
            }
        }

        // Render download latency box plot
        if (results.latencyDownload?.length >= 2) {
            if (elements.downloadLatencyBoxPlot) {
                Charts.boxPlot(elements.downloadLatencyBoxPlot, results.latencyDownload, {
                    width: 300, height: 60,
                    barColor: 'var(--color-download)', unit: 'ms'
                });
            }
            const min = Math.min(...results.latencyDownload);
            const max = Math.max(...results.latencyDownload);
            if (elements.downloadLatencyCount) elements.downloadLatencyCount.textContent = `${results.latencyDownload.length}/5`;
            if (elements.downloadLatencySummary) {
                elements.downloadLatencySummary.textContent = `${min.toFixed(1)} - ${max.toFixed(1)} ms`;
            }
        }

        // Render upload latency box plot
        if (results.latencyUpload?.length >= 2) {
            if (elements.uploadLatencyBoxPlot) {
                Charts.boxPlot(elements.uploadLatencyBoxPlot, results.latencyUpload, {
                    width: 300, height: 60,
                    barColor: 'var(--color-upload)', unit: 'ms'
                });
            }
            const min = Math.min(...results.latencyUpload);
            const max = Math.max(...results.latencyUpload);
            if (elements.uploadLatencyCount) elements.uploadLatencyCount.textContent = `${results.latencyUpload.length}/5`;
            if (elements.uploadLatencySummary) {
                elements.uploadLatencySummary.textContent = `${min.toFixed(1)} - ${max.toFixed(1)} ms`;
            }
        }

        // Update packet loss card
        const pl = results.packetLoss;
        if (pl && pl.sent > 0) {
            if (elements.packetLossBadge) elements.packetLossBadge.textContent = `${pl.received}/${pl.sent}`;
            if (elements.packetLossFill) {
                const successPercent = (pl.received / pl.sent) * 100;
                elements.packetLossFill.style.width = `${successPercent}%`;
            }
            if (elements.packetLossDetail) elements.packetLossDetail.textContent = `${pl.lossPercent.toFixed(2)}%`;
            if (elements.packetsReceived) elements.packetsReceived.textContent = `${pl.received} / ${pl.sent} packets`;
            if (elements.rttMin) elements.rttMin.textContent = `${pl.rttMin.toFixed(1)} ms`;
            if (elements.rttMedian) elements.rttMedian.textContent = `${pl.rttMedian.toFixed(1)} ms`;
            if (elements.rttP90) elements.rttP90.textContent = `${pl.rttP90.toFixed(1)} ms`;
            if (elements.rttJitter) elements.rttJitter.textContent = `${pl.rttJitter.toFixed(1)} ms`;
        } else if (elements.packetLossDetail) {
            elements.packetLossDetail.textContent = `${results.packetLossPercent.toFixed(2)}%`;
        }

        // Render map if coordinates available
        const c = results.coords;
        if (c && elements.mapContainer && (c.serverLat !== 0 || c.serverLon !== 0)) {
            if (c.clientLat !== 0 || c.clientLon !== 0) {
                renderMapWithBothLocations(c.serverLat, c.serverLon, results.server || 'Server',
                                           c.clientLat, c.clientLon);
            } else {
                renderMap(c.serverLat, c.serverLon, results.server || 'Server');
            }
        }

        // Update network quality score
        if (results.networkScore > 0) {
            if (elements.overallScore) elements.overallScore.textContent = results.networkScore;
            if (elements.scoreGrade) {
                let grade = 'Poor';
                if (results.networkScore >= 90) grade = 'Excellent';
                else if (results.networkScore >= 75) grade = 'Good';
                else if (results.networkScore >= 50) grade = 'Fair';
                elements.scoreGrade.textContent = grade;
            }
            // Network score components
            const comp = results.networkScoreComponents;
            if (comp) {
                if (elements.bandwidthBar) elements.bandwidthBar.style.width = `${comp.bandwidth}%`;
                if (elements.bandwidthScore) elements.bandwidthScore.textContent = comp.bandwidth;
                if (elements.latencyBar) elements.latencyBar.style.width = `${comp.latency}%`;
                if (elements.latencyScore) elements.latencyScore.textContent = comp.latency;
                if (elements.stabilityBar) elements.stabilityBar.style.width = `${comp.stability}%`;
                if (elements.stabilityScore) elements.stabilityScore.textContent = comp.stability;
                if (elements.reliabilityBar) elements.reliabilityBar.style.width = `${comp.reliability}%`;
                if (elements.reliabilityScore) elements.reliabilityScore.textContent = comp.reliability;
            }
        }

        // Update quality grades
        if (results.quality) {
            updateQualityScores(results.quality);
        }

        // Update data channel stats
        const dc = results.dataChannelStats;
        if (dc) {
            const typeLabels = { 'host': 'Direct', 'srflx': 'STUN', 'prflx': 'Peer', 'relay': 'Relay', 'unknown': '-' };
            if (elements.webrtcConnectionBadge) {
                elements.webrtcConnectionBadge.textContent = typeLabels[dc.connectionType] || '-';
                elements.webrtcConnectionBadge.className = 'connection-type-badge';
                if (dc.connectionType === 'host') elements.webrtcConnectionBadge.classList.add('direct');
                else if (dc.connectionType === 'srflx' || dc.connectionType === 'prflx') elements.webrtcConnectionBadge.classList.add('stun');
                else if (dc.connectionType === 'relay') elements.webrtcConnectionBadge.classList.add('relay');
            }
            const pathLabels = { 'host': 'Direct', 'srflx': 'STUN NAT', 'prflx': 'Peer reflexive', 'relay': 'TURN relay' };
            if (elements.connectionPath) elements.connectionPath.textContent = pathLabels[dc.connectionType] || '-';
            if (elements.webrtcProtocol) elements.webrtcProtocol.textContent = dc.protocol?.toUpperCase() || 'UDP';
            if (elements.iceRtt) elements.iceRtt.textContent = dc.currentRoundTripTime ? `${dc.currentRoundTripTime.toFixed(1)} ms` : '-';
        }

        // Update loss pattern display
        const lp = results.lossPattern;
        if (lp) {
            if (elements.lossTypeBadge) {
                const typeLabels = { 'none': 'No Loss', 'random': 'Random', 'burst': 'Burst', 'tail': 'Tail' };
                elements.lossTypeBadge.textContent = typeLabels[lp.type] || 'Unknown';
                elements.lossTypeBadge.className = `loss-type-badge ${lp.type}`;
            }
            if (elements.lossTimeline && lp.lossDistribution?.length > 0) {
                const segments = elements.lossTimeline.querySelectorAll('.timeline-segment');
                const maxLoss = Math.max(...lp.lossDistribution, 1);
                segments.forEach((seg, i) => {
                    const loss = lp.lossDistribution[i] || 0;
                    const ratio = loss / maxLoss;
                    seg.className = 'timeline-segment';
                    if (loss === 0) seg.classList.add('loss-none');
                    else if (ratio < 0.5) seg.classList.add('loss-low');
                    else seg.classList.add('loss-high');
                });
            }
            if (elements.burstCount) elements.burstCount.textContent = lp.burstCount > 0 ? lp.burstCount : '-';
            if (elements.maxBurst) elements.maxBurst.textContent = lp.maxBurstLength > 0 ? `${lp.maxBurstLength} pkts` : '-';
            if (elements.avgBurst) elements.avgBurst.textContent = lp.avgBurstLength > 0 ? `${lp.avgBurstLength.toFixed(1)} pkts` : '-';
        }

        // Update bandwidth estimation display
        const bw = results.bandwidthEstimate;
        if (bw) {
            const trendArrows = { 'stable': '→', 'improving': '↑', 'degrading': '↓' };
            if (elements.downloadTrend) {
                elements.downloadTrend.textContent = `${trendArrows[bw.downloadTrend] || '→'} ${bw.downloadTrend}`;
                elements.downloadTrend.className = `bandwidth-trend ${bw.downloadTrend}`;
            }
            if (elements.downloadPeak) elements.downloadPeak.textContent = `${bw.downloadPeakMbps.toFixed(1)} Mbps`;
            if (elements.downloadSustained) elements.downloadSustained.textContent = `${bw.downloadSustainedMbps.toFixed(1)} Mbps`;
            if (elements.downloadVariability) elements.downloadVariability.textContent = `±${(bw.downloadVariability * 100).toFixed(0)}%`;
            if (elements.uploadTrend) {
                elements.uploadTrend.textContent = `${trendArrows[bw.uploadTrend] || '→'} ${bw.uploadTrend}`;
                elements.uploadTrend.className = `bandwidth-trend ${bw.uploadTrend}`;
            }
            if (elements.uploadPeak) elements.uploadPeak.textContent = `${bw.uploadPeakMbps.toFixed(1)} Mbps`;
            if (elements.uploadSustained) elements.uploadSustained.textContent = `${bw.uploadSustainedMbps.toFixed(1)} Mbps`;
            if (elements.uploadVariability) elements.uploadVariability.textContent = `±${(bw.uploadVariability * 100).toFixed(0)}%`;
        }

        // Update test confidence display
        const tc = results.testConfidence;
        if (tc) {
            if (elements.confidenceBadge) {
                const labels = { 'high': 'High Confidence', 'medium': 'Medium Confidence', 'low': 'Low Confidence' };
                elements.confidenceBadge.textContent = labels[tc.overall] || 'Unknown';
                elements.confidenceBadge.className = `confidence-badge ${tc.overall}`;
            }
        }

        // Update timestamp
        if (elements.measureTime) {
            const date = new Date(results.timestamp);
            elements.measureTime.textContent = `Shared result from ${formatTime(date)}`;
        }

        // Show server if available
        if (results.server && elements.serverLocation) {
            elements.serverLocation.textContent = results.server;
        }

        // Update UI to show this is a shared result
        if (elements.startButton) {
            const span = elements.startButton.querySelector('span');
            if (span) {
                span.textContent = 'Run New Test';
            } else {
                elements.startButton.textContent = 'Run New Test';
            }
            elements.startButton.disabled = false;
        }

        publishSharedStageOutcomes(results);
        elements.progressStatus.textContent = 'Shared result';
        state.evidence = { ...results, sharedResult: true, stageOutcomes: state.stageOutcomes };
        window.NetspeedEvidence?.setResults(state.evidence);
        if (elements.downloadButton) elements.downloadButton.disabled = false;
        showToast('Viewing shared speed test results', 3000);
    }

    /**
     * Share results with encoded URL
     */
    async function shareResults() {
        if (!state.summary) return;

        const encoded = encodeResultsForURL();
        if (!encoded) return;

        // Build share URL
        const baseUrl = window.location.origin + window.location.pathname;
        const shareUrl = `${baseUrl}?r=${encoded}`;

        const shareText = `Download: ${state.summary.downloadMbps.toFixed(1)} Mbps | ` +
                         `Upload: ${state.summary.uploadMbps.toFixed(1)} Mbps | ` +
                         `Latency: ${Number.isFinite(state.summary.latencyUnloadedMs) ? state.summary.latencyUnloadedMs.toFixed(1) + ' ms' : 'N/A'}`;

        const shareData = {
            title: 'Speed Test Results',
            text: shareText,
            url: shareUrl
        };

        if (navigator.share) {
            try {
                await navigator.share(shareData);
            } catch (err) {
                if (err.name !== 'AbortError') {
                    copyToClipboard(shareUrl);
                }
            }
        } else {
            copyToClipboard(shareUrl);
        }
    }

    /**
     * Download results as JSON
     */
    function downloadResults() {
        const json = state.evidence ? JSON.stringify(state.evidence, null, 2) : SpeedTest.exportResults();
        const blob = new Blob([json], { type: 'application/json' });
        const url = URL.createObjectURL(blob);

        const a = document.createElement('a');
        a.href = url;
        a.download = `speedtest-results-${Date.now()}.json`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
    }

    /**
     * Copy text to clipboard (with fallback for non-HTTPS)
     */
    function copyToClipboard(text) {
        // Modern clipboard API (requires HTTPS)
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(() => {
                showNotification('Results copied to clipboard');
            }).catch(() => {
                fallbackCopyToClipboard(text);
            });
        } else {
            fallbackCopyToClipboard(text);
        }
    }

    /**
     * Fallback clipboard copy using textarea + execCommand
     */
    function fallbackCopyToClipboard(text) {
        const textarea = document.createElement('textarea');
        textarea.value = text;
        textarea.style.position = 'fixed';
        textarea.style.left = '-9999px';
        document.body.appendChild(textarea);
        textarea.select();
        try {
            document.execCommand('copy');
            showNotification('Results copied to clipboard');
        } catch (err) {
            showNotification('Failed to copy results', 'error');
        }
        document.body.removeChild(textarea);
    }

    /**
     * Show notification
     */
    function showNotification(message, type = 'success') {
        const notification = document.createElement('div');
        notification.className = `notification notification-${type}`;
        notification.textContent = message;

        document.body.appendChild(notification);

        setTimeout(() => {
            notification.classList.add('show');
        }, 10);

        setTimeout(() => {
            notification.classList.remove('show');
            setTimeout(() => notification.remove(), 300);
        }, 3000);
    }

    /**
     * Show error message
     */
    function showError(message) {
        showNotification(message, 'error');
    }

    /**
     * Open modal
     */
    function openModal(modalId) {
        const modal = document.getElementById(modalId);
        if (modal) {
            modal.hidden = false;
            modal.dataset.returnFocus = document.activeElement?.id || '';
            modal.classList.add('active');
            elements.modalClose?.focus();
        }
    }

    /**
     * Close all modals
     */
    function closeModals() {
        document.querySelectorAll('.modal.active').forEach(modal => {
            modal.classList.remove('active');
            modal.hidden = true;
            document.getElementById(modal.dataset.returnFocus)?.focus();
        });
    }

    /**
     * Calculate haversine distance between two points (in km)
     */
    function haversineDistance(lat1, lon1, lat2, lon2) {
        const R = 6371; // Earth's radius in km
        const dLat = (lat2 - lat1) * Math.PI / 180;
        const dLon = (lon2 - lon1) * Math.PI / 180;
        const a = Math.sin(dLat/2) * Math.sin(dLat/2) +
                  Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
                  Math.sin(dLon/2) * Math.sin(dLon/2);
        const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
        return R * c;
    }

    /**
     * Format bytes for display
     */
    function formatBytes(bytes) {
        if (bytes < 1000) return `${bytes} B`;
        if (bytes < 1000000) return `${(bytes / 1000).toFixed(1)} KB`;
        return `${(bytes / 1000000).toFixed(2)} MB`;
    }

    /**
     * Update loss pattern analysis display
     */
    function updateLossPatternDisplay(lossPattern) {
        if (!lossPattern) return;

        // Update badge
        if (elements.lossTypeBadge) {
            const typeLabels = {
                'none': 'No Loss',
                'random': 'Random',
                'burst': 'Burst',
                'tail': 'Tail'
            };
            elements.lossTypeBadge.textContent = typeLabels[lossPattern.type] || 'Unknown';
            elements.lossTypeBadge.className = `loss-type-badge ${lossPattern.type}`;
        }

        // Update timeline segments - transparent for no loss, color only for loss
        if (elements.lossTimeline) {
            const segments = elements.lossTimeline.querySelectorAll('.timeline-segment');
            const maxLoss = Math.max(...lossPattern.lossDistribution, 1);
            segments.forEach((seg, i) => {
                const loss = lossPattern.lossDistribution[i] || 0;
                const ratio = loss / maxLoss;
                seg.className = 'timeline-segment';
                if (loss === 0) {
                    seg.classList.add('loss-none');
                } else if (ratio < 0.5) {
                    seg.classList.add('loss-medium');
                } else {
                    seg.classList.add('loss-high');
                }
            });
        }

        // Update stats
        if (elements.burstCount) {
            elements.burstCount.textContent = lossPattern.burstCount > 0 ? lossPattern.burstCount : '-';
        }
        if (elements.maxBurst) {
            elements.maxBurst.textContent = lossPattern.maxBurstLength > 0 ? `${lossPattern.maxBurstLength} pkts` : '-';
        }
        if (elements.avgBurst) {
            elements.avgBurst.textContent = lossPattern.avgBurstLength > 0 ? `${lossPattern.avgBurstLength.toFixed(1)} pkts` : '-';
        }
    }

    /**
     * Update data channel stats display
     */
    function updateDataChannelStatsDisplay(stats) {

        if (!stats) {
            // Set placeholders for unavailable stats
            const ph = '<span class="placeholder"></span>';
            if (elements.webrtcConnectionBadge) elements.webrtcConnectionBadge.innerHTML = ph;
            if (elements.connectionPath) elements.connectionPath.innerHTML = ph;
            if (elements.webrtcProtocol) elements.webrtcProtocol.innerHTML = ph;
            if (elements.iceRtt) elements.iceRtt.innerHTML = ph;
            return;
        }

        // Connection type badge
        if (elements.webrtcConnectionBadge) {
            const typeLabels = {
                'host': 'Direct',
                'srflx': 'STUN',
                'prflx': 'Peer',
                'relay': 'Relay',
                'unknown': '-'
            };
            elements.webrtcConnectionBadge.textContent = typeLabels[stats.connectionType] || '-';
            elements.webrtcConnectionBadge.className = 'connection-type-badge';
            if (stats.connectionType === 'host') elements.webrtcConnectionBadge.classList.add('direct');
            else if (stats.connectionType === 'srflx' || stats.connectionType === 'prflx') elements.webrtcConnectionBadge.classList.add('stun');
            else if (stats.connectionType === 'relay') elements.webrtcConnectionBadge.classList.add('relay');
        }

        // Connection path (shorter labels)
        if (elements.connectionPath) {
            const pathLabels = {
                'host': 'Direct',
                'srflx': 'STUN NAT',
                'prflx': 'Peer reflexive',
                'relay': 'TURN relay'
            };
            elements.connectionPath.textContent = pathLabels[stats.connectionType] || '-';
        }

        if (elements.webrtcProtocol) {
            elements.webrtcProtocol.textContent = stats.protocol?.toUpperCase() || 'UDP';
        }

        if (elements.iceRtt) {
            elements.iceRtt.textContent = stats.currentRoundTripTime ? `${stats.currentRoundTripTime.toFixed(1)} ms` : '-';
        }
    }

    /**
     * Update bandwidth estimation display
     */
    function updateBandwidthEstimationDisplay(bandwidth) {
        if (!bandwidth) return;

        const trendArrows = {
            'stable': '→',
            'improving': '↑',
            'degrading': '↓'
        };

        // Download
        if (elements.downloadTrend) {
            elements.downloadTrend.textContent = `${trendArrows[bandwidth.downloadTrend] || '→'} ${bandwidth.downloadTrend}`;
            elements.downloadTrend.className = `bandwidth-trend ${bandwidth.downloadTrend}`;
        }
        if (elements.downloadPeak) {
            elements.downloadPeak.textContent = `${bandwidth.downloadPeakMbps.toFixed(1)} Mbps`;
        }
        if (elements.downloadSustained) {
            elements.downloadSustained.textContent = `${bandwidth.downloadSustainedMbps.toFixed(1)} Mbps`;
        }
        if (elements.downloadVariability) {
            elements.downloadVariability.textContent = `±${(bandwidth.downloadVariability * 100).toFixed(0)}%`;
        }

        // Upload
        if (elements.uploadTrend) {
            elements.uploadTrend.textContent = `${trendArrows[bandwidth.uploadTrend] || '→'} ${bandwidth.uploadTrend}`;
            elements.uploadTrend.className = `bandwidth-trend ${bandwidth.uploadTrend}`;
        }
        if (elements.uploadPeak) {
            elements.uploadPeak.textContent = `${bandwidth.uploadPeakMbps.toFixed(1)} Mbps`;
        }
        if (elements.uploadSustained) {
            elements.uploadSustained.textContent = `${bandwidth.uploadSustainedMbps.toFixed(1)} Mbps`;
        }
        if (elements.uploadVariability) {
            elements.uploadVariability.textContent = `±${(bandwidth.uploadVariability * 100).toFixed(0)}%`;
        }
    }

    /**
     * Update network quality score display
     */
    function updateNetworkQualityScoreDisplay(score) {
        if (!score) {
            return;
        }

        if (elements.overallScore) {
            elements.overallScore.textContent = score.overall;
        }

        if (elements.scoreGrade) {
            elements.scoreGrade.textContent = score.grade;
        }

        if (elements.scoreDescription) {
            elements.scoreDescription.textContent = score.description;
        }

        // Component bars
        const components = score.components;
        if (elements.bandwidthBar) elements.bandwidthBar.style.width = `${components.bandwidth}%`;
        if (elements.bandwidthScore) elements.bandwidthScore.textContent = components.bandwidth;

        if (elements.latencyBar) elements.latencyBar.style.width = `${components.latency}%`;
        if (elements.latencyScore) elements.latencyScore.textContent = components.latency;

        if (elements.stabilityBar) elements.stabilityBar.style.width = `${components.stability}%`;
        if (elements.stabilityScore) elements.stabilityScore.textContent = components.stability;

        if (elements.reliabilityBar) elements.reliabilityBar.style.width = `${components.reliability}%`;
        if (elements.reliabilityScore) elements.reliabilityScore.textContent = components.reliability;
    }

    /**
     * Update test confidence display
     */
    function updateTestConfidenceDisplay(confidence) {
        if (!confidence) return;

        if (elements.confidenceBadge) {
            const labels = { high: 'High Confidence', medium: 'Medium Confidence', low: 'Low Confidence' };
            elements.confidenceBadge.textContent = labels[confidence.overall] || 'Unknown';
            elements.confidenceBadge.className = `confidence-badge ${confidence.overall || 'low'}`;
        }

        // Older shared-result URLs carry only the aggregate confidence level.
        // The detailed gates are available on newly measured results.
        const metrics = confidence.metrics;
        if (!metrics) return;

        const sampleCount = metrics.sampleCount || {};
        if (elements.sampleCountIcon) {
            elements.sampleCountIcon.className = `confidence-icon ${sampleCount.adequate ? 'pass' : 'fail'}`;
        }
        if (elements.sampleCountDetail) {
            elements.sampleCountDetail.textContent =
                `Windows DL/UL: ${sampleCount.downloadWindows ?? 0}/${sampleCount.uploadWindows ?? 0}; ` +
                `latency: ${sampleCount.unloadedLatency ?? 0}`;
        }

        const variability = metrics.coefficientOfVariation || {};
        if (elements.variabilityIcon) {
            elements.variabilityIcon.className = `confidence-icon ${variability.acceptable ? 'pass' : 'fail'}`;
        }
        if (elements.variabilityDetail) {
            elements.variabilityDetail.textContent =
                `DL: ±${Number(variability.download || 0).toFixed(0)}%, ` +
                `UL: ±${Number(variability.upload || 0).toFixed(0)}%, ` +
                `RTT: ±${Number(variability.latency || 0).toFixed(0)}%`;
        }

        const timing = metrics.timingAccuracy || {};
        if (elements.timingIcon) {
            elements.timingIcon.className = `confidence-icon ${timing.accurate ? 'pass' : 'fail'}`;
        }
        if (elements.timingDetail) {
            elements.timingDetail.textContent = timing.accurate
                ? 'Verified window and probe timing'
                : 'Fallback or imprecise load timing used';
        }

        const overlap = metrics.loadedOverlap || {};
        const packetTest = metrics.packetTest || {};
        const connectionComplete = overlap.complete === true && packetTest.completed === true;
        if (elements.connectionIcon) {
            elements.connectionIcon.className = `confidence-icon ${connectionComplete ? 'pass' : 'fail'}`;
        }
        if (elements.connectionDetail) {
            const overlapText = `overlap DL/UL ${overlap.downloadAccepted ?? 0}/${overlap.uploadAccepted ?? 0}`;
            elements.connectionDetail.textContent = packetTest.completed
                ? `Directional loss complete; ${overlapText}`
                : `Directional loss incomplete; ${overlapText}`;
        }

        if (elements.confidenceWarnings) {
            const warnings = Array.isArray(confidence.warnings) ? confidence.warnings : [];
            elements.confidenceWarnings.replaceChildren();
            for (const warning of warnings) {
                const item = document.createElement('div');
                item.className = 'confidence-warning';
                item.textContent = String(warning);
                elements.confidenceWarnings.append(item);
            }
        }
    }

    // Initialize when DOM is ready
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }

    // Expose for debugging
    window.NetspeedApp = {
        state,
        startTest,
        retest,
        SpeedTest,
        Charts
    };
})();
