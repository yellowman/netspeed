"""Exercise both CLI providers with piped stdout and a real terminal on stderr."""

import os
import pty
import re
import select
import subprocess
import sys
import threading
import time
from http.server import ThreadingHTTPServer

import cloudflare_fixture as cf
import test_client as ns


def check(binary, provider, spinner):
    uploading = threading.Event()
    release = threading.Event()

    class Handler(ns.ProtocolHandler if provider == "netspeed" else cf.Handler):
        def do_POST(self):
            uploading.set()
            if not release.wait(10):
                self.send_error(504)
                return
            super().do_POST()

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        server.websocket_lock = server.state_lock = threading.Lock()
        server.websocket_upgrade_attempts = server.websocket_connections = server.websocket_messages = 0
        cf.reset_server(server)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        command = [binary, "--provider", provider, "--quick", "--no-packet-loss",
                   "--server", f"http://127.0.0.1:{server.server_port}"]
        if provider == "netspeed":
            command.extend(["--token", ns.TOKEN])
        if not spinner:
            command.append("--no-spinner")
        env = os.environ.copy()
        env.pop("NETSPEED_PROGRESS", None)
        master, slave = pty.openpty()
        try:
            with subprocess.Popen(command, stdout=subprocess.PIPE, stderr=slave, env=env) as client:
                try:
                    assert uploading.wait(25), (provider, client.poll())
                    # The server cannot finish the upload until we have read
                    # the download rows, even if stdout is block buffered.
                    prefix = b""
                    while b"Download total" not in prefix:
                        assert select.select([client.stdout], [], [], 1)[0], "report buffered until exit"
                        data = os.read(client.stdout.fileno(), 4096)
                        assert data, "client exited before upload"
                        prefix += data
                    assert b"Upload total" not in prefix, prefix
                    assert client.poll() is None
                    if spinner:
                        os.set_blocking(master, False)
                        # Drain old frames, then require motion while I/O stalls.
                        while select.select([master], [], [], 0)[0]:
                            os.read(master, 8192)
                        frames = b""
                        deadline = time.monotonic() + 3
                        while len(set(re.findall(rb"\r([|/\\-]) upload", frames))) < 4:
                            left = deadline - time.monotonic()
                            assert left > 0 and select.select([master], [], [], left)[0], frames
                            frames += os.read(master, 8192)
                finally:
                    release.set()
                suffix, _ = client.communicate(timeout=30)
                assert client.returncode == 0
                if not spinner:
                    assert not select.select([master], [], [], 0)[0], "unexpected terminal output"
                report = prefix + suffix
                assert report.isascii() and b"\r" not in report and b"\x1b" not in report
                labels = [s[:18].strip() for s in report.splitlines() if s]
                for label in (b"Provider", b"Idle RTT", b"Download", b"Upload",
                              b"Download window 1", b"Upload window 1", b"Duration"):
                    assert labels.count(label) == 1, labels
                assert labels[-1] == b"Duration"
        finally:
            os.close(slave)
            os.close(master)
            server.shutdown()
            thread.join()


if __name__ == "__main__":
    for mode in ("netspeed", "cloudflare"):
        for enabled in (True, False):
            check(sys.argv[1], mode, enabled)
    print("C live reports and terminal spinners passed")
