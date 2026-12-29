const path = require('path');

const testTurn = process.env.NETSPEED_E2E_TURN === '1';

module.exports = {
    testDir: __dirname,
    timeout: 45_000,
    retries: 0,
    workers: 1,
    use: {
        baseURL: 'http://127.0.0.1:18765',
        browserName: 'chromium',
        headless: true,
        launchOptions: {
            executablePath: process.env.NETSPEED_BROWSER || undefined,
            args: testTurn ? ['--allow-loopback-in-peer-connection'] : []
        }
    },
    webServer: {
        command: [
            'go run ./cmd/netspeedd',
            '--listen 127.0.0.1:18765',
            '--web-dir ./web',
            '--cors=false',
            '--max-bytes 16777216',
            '--max-transfers 64',
            '--max-client-transfers 16',
            '--client-quota-bytes 0',
            ...(testTurn ? ['--embedded-turn', '--embedded-turn-addr 127.0.0.1:0'] : [])
        ].join(' '),
        cwd: path.resolve(__dirname, '..', '..'),
        url: 'http://127.0.0.1:18765/health',
        timeout: 120_000,
        reuseExistingServer: false,
        stdout: 'pipe',
        stderr: 'pipe'
    }
};
