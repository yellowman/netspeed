/* speedtest.h - Protocol-v2 C measurement orchestration. */
#ifndef NETSPEED_SPEEDTEST_H
#define NETSPEED_SPEEDTEST_H

#include "http.h"
#include "types.h"
#include "timing.h"
#include "websocket_ping.h"

#include <pthread.h>
#include <signal.h>

typedef void (*progress_fn)(const char *stage, int current, int total, double value);

#define MAX_WINDOW_WORKERS 16

typedef struct {
    int64_t chunk_bytes;
    int concurrency;
    int window_duration_ms;
    int windows;
    int loaded_window;
    int loaded_probe_count;
} window_plan_t;

window_plan_t speedtest_window_plan(double estimated_mbps, double idle_p90_ms,
                                   int64_t max_bytes, int max_concurrency, bool quick);

typedef struct speedtest {
    config_t *config;
    http_client_t http;
    /* Batches and windows join before reusing the same session index. */
    http_session_t probes[LATENCY_BATCH_SIZE];
    http_session_t transfers[MAX_WINDOW_WORKERS];
    results_t results;
    progress_fn on_progress;
    /* Synchronous, once per completed stage, outside timed transfers. */
    void (*on_report)(report_stage_t, const results_t *, const config_t *);
    bool live_windows;
    volatile sig_atomic_t aborted;
    timing_event_t wake;
    struct timespec deadline;
    pthread_mutex_t error_mutex;
    char last_error[MAX_ERROR_LEN];
    pthread_mutex_t websocket_latency_mutex;
    websocket_ping_session_t websocket_latency;
    bool websocket_latency_disabled;
    char websocket_latency_fallback_reason[MAX_ERROR_LEN];
    int websocket_latency_connections;
    int websocket_latency_warmups;
    int websocket_latency_pings;
} speedtest_t;

void speedtest_init(speedtest_t *test, config_t *config);
void speedtest_set_progress(speedtest_t *test, progress_fn progress);
int speedtest_run(speedtest_t *test);
void speedtest_abort(speedtest_t *test);
void speedtest_cleanup(speedtest_t *test);
const results_t *speedtest_results(const speedtest_t *test);
const char *speedtest_error(const speedtest_t *test);

int speedtest_fetch_meta(speedtest_t *test);
int speedtest_latency(speedtest_t *test, const char *condition, int count);
int speedtest_download(speedtest_t *test);
int speedtest_upload(speedtest_t *test);
int speedtest_packet_loss(speedtest_t *test);

#endif
