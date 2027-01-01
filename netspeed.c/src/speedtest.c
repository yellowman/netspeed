/*
 * speedtest.c - Protocol-v2 measurement engine matching cmd/netspeed.
 */
#include "speedtest.h"

#include "json.h"
#include "measurement_transport.h"
#include "packet_loss.h"
#include "progress.h"
#include "stats.h"
#include "timing.h"

#include <inttypes.h>
#include <math.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>

#define META_BODY_LIMIT (1024U * 1024U)
#define RECEIPT_BODY_LIMIT (64U * 1024U)
#define MEASUREMENT_ERROR_LIMIT 4096U
#define LOADED_PROBE_SPACING_MS 25
#define LOAD_START_PREFERENCE_MS 5
#define LOW_LATENCY_THRESHOLD_MS 50.0
#define HIGH_LATENCY_THRESHOLD_MS 100.0
#define MIN_BANDWIDTH_FOR_PARALLEL 2.0

typedef struct {
    pthread_mutex_t mutex;
    pthread_cond_t started;
    int active;
    int wake_at;
    int preferred;
    uint64_t gap_generation;
} load_activity_t;

typedef struct {
    int active;
    uint64_t gap_generation;
} load_snapshot_t;

typedef struct {
    pthread_mutex_t mutex;
    pthread_cond_t condition;
    bool started;
    int ready;
    int64_t stop_at;
    atomic_bool stop;
} window_control_t;

typedef struct {
    pthread_mutex_t mutex;
    int64_t bytes;
    int requests;
    int64_t started_ms;
    int64_t last_update_ms;
    char upload_window[33];
    int64_t preview_bytes;
    const throughput_sample_t *previous;
    char last_error[MAX_ERROR_LEN];
} window_aggregate_t;

typedef struct {
    speedtest_t *test;
    const char *direction;
    window_plan_t plan;
    int window_index;
    int worker_index;
    load_activity_t *activity;
    window_control_t *control;
    window_aggregate_t *aggregate;
} window_worker_t;

typedef struct {
    speedtest_t *test;
    const char *condition;
    int count;
    load_activity_t *activity;
    window_control_t *control;
    load_snapshot_t before;
    load_snapshot_t after;
    int64_t next_at;
    bool after_gap;
    latency_sample_t samples[LOADED_PROBES_FULL];
    int sample_count;
    int error;
    char error_message[MAX_ERROR_LEN];
} loaded_probe_task_t;

static bool probe_begin(void *opaque);
static void probe_end(void *opaque);

typedef struct {
    speedtest_t *test;
    char condition[16];
    int sequence;
    int session_index;
    latency_sample_t sample;
    int error;
} latency_task_t;

static void set_error(speedtest_t *test, const char *format, ...)
{
    if (!test) {
        return;
    }
    pthread_mutex_lock(&test->error_mutex);
    va_list arguments;
    va_start(arguments, format);
    vsnprintf(test->last_error, sizeof(test->last_error), format, arguments);
    va_end(arguments);
    pthread_mutex_unlock(&test->error_mutex);
}

static void copy_error(speedtest_t *test, char *destination, size_t capacity)
{
    if (!test || !destination || capacity == 0) {
        return;
    }
    pthread_mutex_lock(&test->error_mutex);
    snprintf(destination, capacity, "%s", test->last_error);
    pthread_mutex_unlock(&test->error_mutex);
}

static bool test_expired(speedtest_t *test)
{
    if (test->aborted) {
        set_error(test, "test interrupted");
        return true;
    }
    if (!timing_before_deadline(&test->deadline)) {
        set_error(test, "total test timeout exceeded");
        return true;
    }
    return false;
}

static int required_successful_runs(int total)
{
    if (total <= 1) {
        return total;
    }
    return (total + 1) / 2;
}

static bool content_type_prefix(const char *value, const char *prefix)
{
    return value && prefix && strncasecmp(value, prefix, strlen(prefix)) == 0;
}

static int append_throughput(speedtest_t *test, const throughput_sample_t *sample)
{
    if (test->results.throughput_count >= MAX_SAMPLES) {
        set_error(test, "throughput sample capacity exceeded");
        return ERR_MEMORY;
    }
    test->results.throughput_samples[test->results.throughput_count++] = *sample;
    return ERR_OK;
}

static int append_latency(speedtest_t *test, const latency_sample_t *sample)
{
    if (test->results.latency_count >= MAX_SAMPLES) {
        set_error(test, "latency sample capacity exceeded");
        return ERR_MEMORY;
    }
    test->results.latency_samples[test->results.latency_count++] = *sample;
    return ERR_OK;
}

static int validate_status(speedtest_t *test, http_session_t *session,
                           const http_response_t *response, int expected,
                           const char *operation)
{
    if (response->status_code == expected) {
        return ERR_OK;
    }
    set_error(test, "%s returned HTTP %d%s%s", operation, response->status_code,
              http_session_error(session)[0] ? ": " : "",
              http_session_error(session)[0] ? http_session_error(session) : "");
    return ERR_HTTP;
}

static void disable_websocket_latency_locked(speedtest_t *test,
                                              const char *reason)
{
    test->websocket_latency_disabled = true;
    snprintf(test->websocket_latency_fallback_reason,
             sizeof(test->websocket_latency_fallback_reason),
             "WebSocket latency unavailable: %.430s; using warm HTTP fallback",
             reason && *reason ? reason : "unknown WebSocket transport error");
    websocket_ping_session_cleanup(&test->websocket_latency);
}

static bool measure_websocket_latency(speedtest_t *test,
                                      const char *condition,
                                      int sequence,
                                      latency_sample_t *sample,
                                      loaded_probe_task_t *load,
                                      char *fallback_reason,
                                      size_t fallback_capacity)
{
    const measurement_selection_t *selection =
        &test->results.meta.measurement_selection;
    if (!selection->websocket_ping_path[0]) {
        return false;
    }

    pthread_mutex_lock(&test->websocket_latency_mutex);
    if (test->websocket_latency_disabled) {
        snprintf(fallback_reason, fallback_capacity, "%s",
                 test->websocket_latency_fallback_reason);
        pthread_mutex_unlock(&test->websocket_latency_mutex);
        return false;
    }

    if (!websocket_ping_supported()) {
        disable_websocket_latency_locked(
            test, "this libcurl build does not provide the required connected-socket API");
        snprintf(fallback_reason, fallback_capacity, "%s",
                 test->websocket_latency_fallback_reason);
        pthread_mutex_unlock(&test->websocket_latency_mutex);
        return false;
    }

    if (!test->websocket_latency.connected) {
        int status = websocket_ping_open(
            &test->websocket_latency,
            selection->websocket_ping_path,
            selection->websocket_ping_protocol,
            selection->websocket_ping_payload_bytes);
        if (status != ERR_OK) {
            char reason[MAX_ERROR_LEN];
            snprintf(reason, sizeof(reason), "%s",
                     websocket_ping_error(&test->websocket_latency));
            disable_websocket_latency_locked(test, reason);
            snprintf(fallback_reason, fallback_capacity, "%s",
                     test->websocket_latency_fallback_reason);
            pthread_mutex_unlock(&test->websocket_latency_mutex);
            return false;
        }
        test->websocket_latency_connections++;

        double ignored_rtt = 0;
        status = websocket_ping_measure(&test->websocket_latency,
                                        UINT32_MAX, &ignored_rtt);
        if (status != ERR_OK) {
            char reason[MAX_ERROR_LEN];
            snprintf(reason, sizeof(reason), "warmup failed: %s",
                     websocket_ping_error(&test->websocket_latency));
            disable_websocket_latency_locked(test, reason);
            snprintf(fallback_reason, fallback_capacity, "%s",
                     test->websocket_latency_fallback_reason);
            pthread_mutex_unlock(&test->websocket_latency_mutex);
            return false;
        }
        test->websocket_latency_warmups++;
    }

    if (load && !probe_begin(load)) {
        pthread_mutex_unlock(&test->websocket_latency_mutex);
        return false;
    }
    int64_t started = timing_now_ms();
    double rtt_ms = 0;
    int status = websocket_ping_measure(&test->websocket_latency,
                                        (uint32_t)sequence, &rtt_ms);
    int64_t ended = timing_now_ms();
    if (load)
        probe_end(load);
    if (status != ERR_OK) {
        char reason[MAX_ERROR_LEN];
        snprintf(reason, sizeof(reason), "message echo failed: %s",
                 websocket_ping_error(&test->websocket_latency));
        disable_websocket_latency_locked(test, reason);
        snprintf(fallback_reason, fallback_capacity, "%s",
                 test->websocket_latency_fallback_reason);
        pthread_mutex_unlock(&test->websocket_latency_mutex);
        return false;
    }
    test->websocket_latency_pings++;

    memset(sample, 0, sizeof(*sample));
    sample->ts = ended;
    sample->started_at = started;
    sample->ended_at = ended;
    sample->rtt_ms = rtt_ms;
    snprintf(sample->condition, sizeof(sample->condition), "%s", condition);
    snprintf(sample->timing_source, sizeof(sample->timing_source), "%s",
             "websocket-message");
    sample->connection_reused = true;
    snprintf(sample->probe_transport, sizeof(sample->probe_transport), "%s",
             "websocket");
    snprintf(sample->probe_method, sizeof(sample->probe_method), "%s", "MESSAGE");
    snprintf(sample->probe_path, sizeof(sample->probe_path), "%s",
             selection->websocket_ping_path);
    snprintf(sample->websocket_protocol, sizeof(sample->websocket_protocol), "%s",
             selection->websocket_ping_protocol);
    pthread_mutex_unlock(&test->websocket_latency_mutex);
    return true;
}

static int measure_latency_with_session(speedtest_t *test, http_session_t *session,
                                        const char *condition, int sequence,
                                        latency_sample_t *sample, loaded_probe_task_t *load)
{
    if (test_expired(test)) {
        return ERR_TIMEOUT;
    }
    char websocket_fallback[MAX_ERROR_LEN] = {0};
    if (measure_websocket_latency(test, condition, sequence, sample, load,
                                  websocket_fallback,
                                  sizeof(websocket_fallback))) {
        return ERR_OK;
    }
    if (load && atomic_load(&load->control->stop))
        return ERR_TIMEOUT;
    const measurement_selection_t *selection =
        &test->results.meta.measurement_selection;
    int attempts = selection->warm_connection_ping ? 3 : 1;
    for (int attempt = 0; attempt < attempts; attempt++) {
        char path[MAX_URL_LEN];
        int error = measurement_build_latency_path(session, selection, condition,
                                                   sequence, attempt, path,
                                                   sizeof(path));
        if (error != ERR_OK) {
            set_error(test, "latency measurement path exceeded the safe request limit");
            return error;
        }
        http_probe_t probe = {
            .begin = load ? probe_begin : NULL,
            .end = load ? probe_end : NULL,
            .opaque = load,
        };
        http_response_t response;
        error = http_measure_empty(session, path, selection->latency_method, &probe, &response);
        if (error != ERR_OK) {
            set_error(test, "latency request failed: %s", http_session_error(session));
            http_response_free(&response);
            return error;
        }
        error = validate_status(test, session, &response, 200, "latency request");
        if (error == ERR_OK) {
            char transport_error[MAX_ERROR_LEN] = {0};
            error = selection->latency_uses_download_endpoint
                        ? measurement_verify_download(selection, &response, 0,
                                                      "latency", transport_error,
                                                      sizeof(transport_error))
                        : measurement_verify_latency(selection, &response,
                                                     transport_error,
                                                     sizeof(transport_error));
            if (error != ERR_OK) {
                set_error(test, "latency response contract failed: %s", transport_error);
            }
        }
        if (error == ERR_OK && response.transferred_bytes != 0) {
            set_error(test, "latency response contained %" PRId64 " bytes; expected 0",
                      response.transferred_bytes);
            error = ERR_PROTOCOL;
        }
        if (error == ERR_OK && response.request_to_first_byte_ms <= 0) {
            set_error(test, "latency request produced invalid timing %.3f ms",
                      response.request_to_first_byte_ms);
            error = ERR_PROTOCOL;
        }
        if (error != ERR_OK) {
            http_response_free(&response);
            return error;
        }
        if (selection->warm_connection_ping && !response.connection_reused) {
            http_response_free(&response);
            continue;
        }

        memset(sample, 0, sizeof(*sample));
        sample->ts = probe.ended_at;
        sample->started_at = probe.started_at;
        sample->ended_at = probe.ended_at;
        sample->rtt_ms = response.request_to_first_byte_ms;
        snprintf(sample->condition, sizeof(sample->condition), "%s", condition);
        snprintf(sample->timing_source, sizeof(sample->timing_source), "%s",
                 "libcurl-first-byte");
        sample->connection_reused = response.connection_reused;
        snprintf(sample->probe_transport, sizeof(sample->probe_transport), "%s", "http");
        snprintf(sample->probe_method, sizeof(sample->probe_method), "%s",
                 selection->latency_method);
        snprintf(sample->probe_path, sizeof(sample->probe_path), "%s",
                 selection->latency_path);
        if (websocket_fallback[0]) {
            snprintf(sample->probe_fallback_reason,
                     sizeof(sample->probe_fallback_reason), "%s",
                     websocket_fallback);
        }
        http_response_free(&response);
        return ERR_OK;
    }
    set_error(test,
              "server advertised warm connection latency but %s %s was not reused after %d probes",
              selection->latency_method, selection->latency_path, attempts);
    return ERR_PROTOCOL;
}

static int measure_download_with_session(speedtest_t *test, http_session_t *session,
                                         const char *profile, int64_t bytes, int run,
                                         const http_activity_t *activity,
                                         throughput_sample_t *sample)
{
    if (bytes < 0 || bytes > test->results.meta.max_transfer_bytes) {
        set_error(test, "download size %" PRId64 " exceeds negotiated maximum %" PRId64,
                  bytes, test->results.meta.max_transfer_bytes);
        return ERR_PROTOCOL;
    }
    char path[MAX_URL_LEN];
    int path_error = measurement_build_download_path(
        session, &test->results.meta.measurement_selection, bytes, profile, run, "",
        path, sizeof(path));
    if (path_error != ERR_OK) {
        set_error(test, "download measurement path exceeded the safe request limit");
        return path_error;
    }
    http_response_t response;
    int error = http_measure_download(session, path, bytes, activity, &response);
    if (error != ERR_OK) {
        set_error(test, "download request failed: %s", http_session_error(session));
        http_response_free(&response);
        return error;
    }
    error = validate_status(test, session, &response, 200, "download request");
    if (error == ERR_OK && !content_type_prefix(response.content_type, "application/octet-stream")) {
        set_error(test, "download returned unexpected content type %s", response.content_type);
        error = ERR_PROTOCOL;
    }
    if (error == ERR_OK) {
        char transport_error[MAX_ERROR_LEN] = {0};
        error = measurement_verify_download(
            &test->results.meta.measurement_selection, &response, bytes, "download",
            transport_error, sizeof(transport_error));
        if (error != ERR_OK) {
            set_error(test, "download response contract failed: %s", transport_error);
        }
    }
    if (error == ERR_OK && response.content_length >= 0 && response.content_length != bytes) {
        set_error(test, "download Content-Length was %" PRId64 "; expected %" PRId64,
                  response.content_length, bytes);
        error = ERR_PROTOCOL;
    }
    if (error == ERR_OK && response.transferred_bytes != bytes) {
        set_error(test, "download returned %" PRId64 " bytes; expected %" PRId64,
                  response.transferred_bytes, bytes);
        error = ERR_PROTOCOL;
    }
    if (error == ERR_OK && response.body_duration_ms <= 0) {
        set_error(test, "download produced invalid body duration %.3f ms",
                  response.body_duration_ms);
        error = ERR_PROTOCOL;
    }
    if (error == ERR_OK) {
        memset(sample, 0, sizeof(*sample));
        sample->ts = timing_now_ms();
        snprintf(sample->direction, sizeof(sample->direction), "%s", "download");
        sample->size_bytes = bytes;
        sample->duration_ms = response.body_duration_ms;
        sample->mbps = bytes_to_mbps(bytes, response.body_duration_ms);
        snprintf(sample->profile, sizeof(sample->profile), "%s", profile);
        sample->run_index = run;
        snprintf(sample->timing_source, sizeof(sample->timing_source), "%s", "libcurl-body");
    }
    http_response_free(&response);
    return error;
}

static int parse_upload_receipt(const char *body, int64_t expected_bytes,
                                int64_t *accepted_bytes, int64_t *duration_ns, int64_t *window_bytes)
{
    json_value_t *root = json_parse(body ? body : "");
    if (!root) {
        return -1;
    }
    bool ok = json_get_bool(root, "ok", false);
    double accepted = json_get_number(root, "acceptedBytes", -1);
    double duration = json_get_number(root, "serverDurationNs", -1);
    double snapshot = json_get_number(root, "windowReadBytes", 0);
    if (snapshot > 0 && snapshot <= 9007199254740991.0 && floor(snapshot) == snapshot)
        *window_bytes = (int64_t)snapshot;
    json_free(root);
    if (!ok || accepted < 0 || duration < 0 || (int64_t)accepted != expected_bytes) {
        return -1;
    }
    *accepted_bytes = (int64_t)accepted;
    *duration_ns = (int64_t)duration;
    return 0;
}

static int measure_upload_with_session(speedtest_t *test, http_session_t *session,
                                       const char *profile, int64_t bytes, int run,
                                       const http_activity_t *activity, const char *window,
                                       throughput_sample_t *sample)
{
    if (bytes < 0 || bytes > test->results.meta.max_transfer_bytes) {
        set_error(test, "upload size %" PRId64 " exceeds negotiated maximum %" PRId64,
                  bytes, test->results.meta.max_transfer_bytes);
        return ERR_PROTOCOL;
    }
    char path[MAX_URL_LEN];
    int path_error = measurement_build_upload_path(
        session, &test->results.meta.measurement_selection, bytes, profile, run,
        path, sizeof(path));
    if (path_error == ERR_OK && window && window[0]) {
        size_t used = strlen(path);
        int n = snprintf(path + used, sizeof(path) - used, "%cuploadWindow=%s",
                         strchr(path, '?') ? '&' : '?', window);
        if (n < 0 || (size_t)n >= sizeof(path) - used)
            path_error = ERR_ARGS;
    }
    if (path_error != ERR_OK) {
        set_error(test, "upload measurement path exceeded the safe request limit");
        return path_error;
    }
    http_response_t response;
    int error = http_measure_upload(session, path, bytes, activity, RECEIPT_BODY_LIMIT, &response);
    if (error != ERR_OK) {
        set_error(test, "upload request failed: %s", http_session_error(session));
        http_response_free(&response);
        return error;
    }
    error = validate_status(test, session, &response, 200, "upload request");
    if (error == ERR_OK && !content_type_prefix(response.content_type, "application/json")) {
        set_error(test, "upload receipt returned unexpected content type %s", response.content_type);
        error = ERR_PROTOCOL;
    }
    if (error == ERR_OK) {
        char transport_error[MAX_ERROR_LEN] = {0};
        error = measurement_verify_upload(
            &test->results.meta.measurement_selection, &response, bytes,
            transport_error, sizeof(transport_error));
        if (error != ERR_OK) {
            set_error(test, "upload response contract failed: %s", transport_error);
        }
    }
    int64_t accepted = 0;
    int64_t duration_ns = 0;
    int64_t window_bytes = 0;
    if (error == ERR_OK && parse_upload_receipt(response.body, bytes, &accepted, &duration_ns, &window_bytes) != 0) {
        set_error(test, "upload receipt did not verify the exact %" PRId64 "-byte body", bytes);
        error = ERR_PROTOCOL;
    }
    double duration_ms = (double)duration_ns / 1000000.0;
    const char *timing_source = "server-receipt";
    if (error == ERR_OK && duration_ms <= 0) {
        duration_ms = response.body_duration_ms;
        timing_source = "libcurl-upload";
    }
    if (error == ERR_OK && duration_ms <= 0) {
        set_error(test, "upload produced invalid duration %.3f ms", duration_ms);
        error = ERR_PROTOCOL;
    }
    if (error == ERR_OK) {
        memset(sample, 0, sizeof(*sample));
        sample->ts = timing_now_ms();
        snprintf(sample->direction, sizeof(sample->direction), "%s", "upload");
        sample->size_bytes = accepted;
        sample->window_read_bytes = window_bytes;
        sample->duration_ms = duration_ms;
        sample->mbps = bytes_to_mbps(accepted, duration_ms);
        snprintf(sample->profile, sizeof(sample->profile), "%s", profile);
        sample->run_index = run;
        snprintf(sample->timing_source, sizeof(sample->timing_source), "%s", timing_source);
    }
    http_response_free(&response);
    return error;
}

/* One owner per easy handle. curl_easy_reset preserves the connection
 * cache so a new window does not restart DNS, TCP and TLS for every flow. */
static http_session_t *reuse_session(speedtest_t *test, http_session_t *session)
{
    if (!session->easy) {
        http_session_init(session, &test->http);
    }
    return session;
}

static void *latency_worker_main(void *opaque)
{
    latency_task_t *task = opaque;
    http_session_t *session = reuse_session(task->test, &task->test->probes[task->session_index]);
    if (!session->easy) {
        task->error = ERR_MEMORY;
        return NULL;
    }
    task->error = measure_latency_with_session(task->test, session, task->condition,
                                               task->sequence, &task->sample, NULL);
    return NULL;
}

static int run_parallel_latency(speedtest_t *test, const char *condition, int start_sequence,
                                int count, latency_sample_t *samples, int *sample_count)
{
    latency_task_t tasks[LATENCY_BATCH_SIZE];
    pthread_t threads[LATENCY_BATCH_SIZE];
    bool created[LATENCY_BATCH_SIZE];
    memset(tasks, 0, sizeof(tasks));
    memset(created, 0, sizeof(created));
    for (int index = 0; index < count; index++) {
        tasks[index].test = test;
        tasks[index].session_index = index;
        snprintf(tasks[index].condition, sizeof(tasks[index].condition), "%s", condition);
        tasks[index].sequence = start_sequence + index;
        if (pthread_create(&threads[index], NULL, latency_worker_main, &tasks[index]) != 0) {
            tasks[index].error = ERR_NETWORK;
            continue;
        }
        created[index] = true;
    }
    for (int index = 0; index < count; index++) {
        if (created[index]) {
            pthread_join(threads[index], NULL);
        }
        if (created[index] && tasks[index].error == ERR_OK) {
            samples[(*sample_count)++] = tasks[index].sample;
        }
    }
    return ERR_OK;
}

static double quick_bandwidth_estimate(speedtest_t *test)
{
    if (test->results.meta.max_transfer_bytes < BASELINE_SMALL_BYTES) {
        return 0;
    }
    http_session_t *session = reuse_session(test, &test->transfers[0]);
    if (!session->easy) {
        return 0;
    }
    throughput_sample_t sample;
    int error = measure_download_with_session(test, session, "estimate",
                                              BASELINE_SMALL_BYTES, 0, NULL, &sample);
    return error == ERR_OK ? sample.mbps : 0;
}

int speedtest_latency(speedtest_t *test, const char *condition, int count)
{
    if (test->config->quick) {
        count = LATENCY_PROBES_QUICK;
    }
    latency_sample_t samples[LATENCY_PROBES_FULL];
    int sample_count = 0;
    int initial = count < INITIAL_PROBES ? count : INITIAL_PROBES;
    http_session_t *session = reuse_session(test, &test->probes[0]);
    if (!session->easy) {
        set_error(test, "failed to initialize HTTP latency session");
        return ERR_MEMORY;
    }
    for (int index = 0; index < initial; index++) {
        latency_sample_t sample;
        if (measure_latency_with_session(test, session, condition, index, &sample, NULL) == ERR_OK) {
            samples[sample_count++] = sample;
            if (test->on_progress) {
                test->on_progress("latency", index + 1, count, sample.rtt_ms);
            }
        }
    }
    if (sample_count == 0) {
        set_error(test, "%s latency test produced no valid samples", condition);
        return ERR_INCOMPLETE;
    }
    double rtts[LATENCY_PROBES_FULL];
    for (int index = 0; index < sample_count; index++) {
        rtts[index] = samples[index].rtt_ms;
    }
    double median = stats_percentile(rtts, (size_t)sample_count, 50);
    bool parallel = median < LOW_LATENCY_THRESHOLD_MS;
    if (median >= LOW_LATENCY_THRESHOLD_MS && median < HIGH_LATENCY_THRESHOLD_MS) {
        parallel = true;
    } else if (median >= HIGH_LATENCY_THRESHOLD_MS) {
        parallel = quick_bandwidth_estimate(test) >= MIN_BANDWIDTH_FOR_PARALLEL;
    }

    if (parallel) {
        int batch_size = LATENCY_BATCH_SIZE;
        if (test->results.meta.max_concurrent_transfers_per_client < batch_size) {
            batch_size = test->results.meta.max_concurrent_transfers_per_client;
        }
        if (batch_size < 1) {
            batch_size = 1;
        }
        /* Bound failed batches too. A failed batch must not spin until the
         * entire test deadline or duplicate sequence numbers. */
        for (int seq = initial; seq < count && !test_expired(test); seq += batch_size) {
            int batch = count - seq;
            if (batch > batch_size) {
                batch = batch_size;
            }
            run_parallel_latency(test, condition, seq, batch, samples, &sample_count);
            if (test->on_progress) {
                test->on_progress("latency", sample_count, count, median);
            }
        }
    } else {
        for (int sequence = initial; sequence < count && !test_expired(test); sequence++) {
            latency_sample_t sample;
            if (measure_latency_with_session(test, session, condition, sequence, &sample, NULL) == ERR_OK) {
                samples[sample_count++] = sample;
                if (test->on_progress) {
                    test->on_progress("latency", sample_count, count, sample.rtt_ms);
                }
            }
        }
    }
    if (sample_count < required_successful_runs(count)) {
        set_error(test, "%s latency test produced %d/%d valid samples", condition, sample_count, count);
        return ERR_INCOMPLETE;
    }
    for (int index = 0; index < sample_count; index++) {
        int error = append_latency(test, &samples[index]);
        if (error != ERR_OK) {
            return error;
        }
    }
    return ERR_OK;
}

static void report_stage(speedtest_t *test, report_stage_t stage)
{
    if (!test->on_report) return;
    if (stage == REPORT_IDLE || stage == REPORT_DOWNLOAD || stage == REPORT_UPLOAD)
        calculate_summary(&test->results);
    test->on_report(stage, &test->results, test->config);
}

static int run_baseline(speedtest_t *test, const char *direction)
{
    const int64_t sizes[] = {BASELINE_SMALL_BYTES, BASELINE_LARGE_BYTES};
    const char *names[] = {"100kB", "1MB"};
    if (test->results.meta.max_transfer_bytes < BASELINE_LARGE_BYTES) {
        set_error(test, "server transfer limit %" PRId64 " is below the 1MB %s baseline",
                  test->results.meta.max_transfer_bytes, direction);
        return ERR_PROTOCOL;
    }
    http_session_t *session = reuse_session(test, &test->transfers[0]);
    if (!session->easy) {
        return ERR_MEMORY;
    }
    int completed = 0;
    int total = 2 * BASELINE_RUNS;
    for (int profile = 0; profile < 2; profile++) {
        throughput_sample_t valid[BASELINE_RUNS];
        int valid_count = 0;
        for (int run = 0; run < BASELINE_RUNS && !test_expired(test); run++) {
            throughput_sample_t sample;
            int error = strcmp(direction, "download") == 0
                            ? measure_download_with_session(test, session, names[profile], sizes[profile], run, NULL, &sample)
                            : measure_upload_with_session(test, session, names[profile], sizes[profile], run, NULL, NULL, &sample);
            if (error != ERR_OK) {
                continue;
            }
            snprintf(sample.sample_kind, sizeof(sample.sample_kind), "%s", "baseline");
            valid[valid_count++] = sample;
            completed++;
            if (test->on_progress) {
                const char *stage = direction;
                if (test->live_windows) {
                    stage = !strcmp(direction, "download") ? "download baseline" : "upload baseline";
                }
                test->on_progress(stage, completed, total, test->live_windows ? 0 : sample.mbps);
            }
        }
        if (valid_count < required_successful_runs(BASELINE_RUNS)) {
            set_error(test, "%s baseline %s produced %d/%d valid samples",
                      direction, names[profile], valid_count, BASELINE_RUNS);
            return ERR_INCOMPLETE;
        }
        for (int index = 0; index < valid_count; index++) {
            int error = append_throughput(test, &valid[index]);
            if (error != ERR_OK) {
                return error;
            }
        }
        report_stage(test, REPORT_BASELINE);
    }
    return ERR_OK;
}

static double median_baseline_speed(const speedtest_t *test, const char *direction)
{
    double values[BASELINE_RUNS];
    size_t count = 0;
    for (int index = 0; index < test->results.throughput_count; index++) {
        const throughput_sample_t *sample = &test->results.throughput_samples[index];
        if (strcmp(sample->direction, direction) == 0 && strcmp(sample->profile, "1MB") == 0 &&
            count < BASELINE_RUNS) {
            values[count++] = sample->mbps;
        }
    }
    return count ? stats_percentile(values, count, 50) : 10;
}

static int window_workers(double mbps, int max_concurrency)
{
    int workers = 1;
    if (mbps >= 10000)
        workers = MAX_WINDOW_WORKERS;
    else if (mbps >= 2000)
        workers = 8;
    else if (mbps >= 500)
        workers = 4;
    else if (mbps >= 100)
        workers = 2;

    /* Reserve a slot for loaded latency before dividing the byte budget. */
    int ceiling = max_concurrency > 1 ? max_concurrency - 1 : 1;
    return workers < ceiling ? workers : ceiling;
}

static double request_target_ms(const window_plan_t *plan, double idle_p90_ms)
{
    if (!isfinite(idle_p90_ms) || idle_p90_ms <= 0)
        return WINDOW_TARGET_MS;

    /* Each GET waits for a response and each POST waits for a receipt.
     * Budget one set of echoes between request boundaries on slow paths.
     * Keep at least two nominal requests per window before byte rounding. */
    int probes = plan->loaded_probe_count;
    double train = probes * idle_p90_ms + (probes - 1) * LOADED_PROBE_SPACING_MS;
    return fmax(WINDOW_TARGET_MS, fmin(train, plan->window_duration_ms / 2.0));
}

window_plan_t speedtest_window_plan(double estimated_mbps, double idle_p90_ms,
                                   int64_t max_bytes, int max_concurrency, bool quick)
{
    if (!isfinite(estimated_mbps) || estimated_mbps <= 0)
        estimated_mbps = 10;
    window_plan_t plan = {
        .concurrency = window_workers(estimated_mbps, max_concurrency),
        .window_duration_ms = quick ? WINDOW_DURATION_QUICK_MS : WINDOW_DURATION_FULL_MS,
        .windows = quick ? WINDOW_COUNT_QUICK : WINDOW_COUNT_FULL,
        .loaded_window = quick ? 0 : 1,
        .loaded_probe_count = quick ? LOADED_PROBES_QUICK : LOADED_PROBES_FULL,
    };
    double ms = request_target_ms(&plan, idle_p90_ms);
    double bytes = estimated_mbps * 125.0 * ms / plan.concurrency;
    /* Bound fast or invalid estimates before the floating-point cast. */
    bytes = fmin(bytes, MAX_WINDOW_CHUNK_BYTES);
    int64_t chunk = (int64_t)ceil(bytes / 65536.0) * 65536LL;
    if (chunk < MIN_WINDOW_CHUNK_BYTES)
        chunk = MIN_WINDOW_CHUNK_BYTES;
    if (max_bytes > 0 && chunk > max_bytes)
        chunk = max_bytes;
    plan.chunk_bytes = chunk;
    return plan;
}

static void load_activity_init(load_activity_t *activity, int workers)
{
    memset(activity, 0, sizeof(*activity));
    activity->preferred = workers < 3 ? workers : 3;
    pthread_mutex_init(&activity->mutex, NULL);
    pthread_cond_init(&activity->started, NULL);
}

static void load_activity_destroy(load_activity_t *activity)
{
    pthread_cond_destroy(&activity->started);
    pthread_mutex_destroy(&activity->mutex);
}

static void load_begin(void *opaque)
{
    load_activity_t *activity = opaque;
    pthread_mutex_lock(&activity->mutex);
    if (++activity->active == activity->wake_at) {
        pthread_cond_signal(&activity->started);
    }
    pthread_mutex_unlock(&activity->mutex);
}

static void load_end(void *opaque)
{
    load_activity_t *activity = opaque;
    pthread_mutex_lock(&activity->mutex);
    if (activity->active > 0) {
        activity->active--;
        if (activity->active == 0) {
            activity->gap_generation++;
        }
    }
    pthread_mutex_unlock(&activity->mutex);
}

static void probe_end(void *opaque)
{
    loaded_probe_task_t *task = opaque;
    load_activity_t *activity = task->activity;
    pthread_mutex_lock(&activity->mutex);
    task->after.active = activity->active;
    task->after.gap_generation = activity->gap_generation;
    pthread_mutex_unlock(&activity->mutex);
}

static struct timespec probe_deadline(int64_t delay_ms)
{
    struct timespec until;
    clock_gettime(CLOCK_REALTIME, &until);
    until.tv_nsec += (long)delay_ms * 1000000L;
    until.tv_sec += until.tv_nsec / 1000000000L;
    until.tv_nsec %= 1000000000L;
    return until;
}

/* Caller holds the activity lock. Only signal on the requested transition.
 * A quiet interval (wake_at == 0) can still be interrupted by shutdown. */
static void probe_wait(loaded_probe_task_t *task, int64_t delay_ms, int wake_at)
{
    if (delay_ms <= 0)
        return;
    load_activity_t *activity = task->activity;
    struct timespec until = probe_deadline(delay_ms);
    activity->wake_at = wake_at;
    while (!atomic_load(&task->control->stop) &&
           pthread_cond_timedwait(&activity->started, &activity->mutex, &until) == 0) {
        if (wake_at && activity->active >= wake_at)
            break;
    }
    activity->wake_at = 0;
}

/* Arm the probe only once the transport is ready. After a gap, prefer a
 * fresh start during the second half of the existing backoff. Otherwise
 * give short parallel bodies a brief chance to overlap. No transfer waits
 * for a probe, and a single active body always suffices at the deadline. */
static bool probe_begin(void *opaque)
{
    loaded_probe_task_t *task = opaque;
    load_activity_t *activity = task->activity;
    window_control_t *control = task->control;
    pthread_mutex_lock(&activity->mutex);
    int64_t delay = task->next_at - timing_monotonic_ms();
    if (task->after_gap) {
        probe_wait(task, delay / 2, 0);
        probe_wait(task, task->next_at - timing_monotonic_ms(), activity->preferred);
    } else {
        probe_wait(task, delay, 0);
        if (activity->preferred > 1 && activity->active < activity->preferred)
            probe_wait(task, LOAD_START_PREFERENCE_MS, activity->preferred);
    }
    task->next_at = 0;
    task->after_gap = false;
    activity->wake_at = 1;
    while (activity->active == 0 && !atomic_load(&control->stop)) {
        pthread_cond_wait(&activity->started, &activity->mutex);
    }
    activity->wake_at = 0;
    task->before.active = activity->active;
    task->before.gap_generation = activity->gap_generation;
    bool running = !atomic_load(&control->stop) && timing_monotonic_ms() < control->stop_at;
    pthread_mutex_unlock(&activity->mutex);
    return running;
}

static void aggregate_success(window_worker_t *worker, const throughput_sample_t *sample)
{
    window_aggregate_t *aggregate = worker->aggregate;
    pthread_mutex_lock(&aggregate->mutex);
    aggregate->bytes += sample->size_bytes;
    aggregate->requests++;
    if (worker->test->live_windows) {
        int64_t displayed = aggregate->bytes;
        if (worker->plan.concurrency > 1 && strcmp(worker->direction, "upload") == 0) {
            displayed = ns_upload_preview_bytes(aggregate->preview_bytes, aggregate->bytes,
                                                sample, worker->plan.concurrency);
            if (aggregate->last_error[0] || displayed <= aggregate->preview_bytes) {
                pthread_mutex_unlock(&aggregate->mutex);
                return;
            }
            aggregate->preview_bytes = displayed;
        }
        int64_t elapsed = timing_monotonic_ms() - aggregate->started_ms;
        if (elapsed - aggregate->last_update_ms >= 100) {
            aggregate->last_update_ms = elapsed;
            int width = worker->plan.window_duration_ms;
            int current = worker->window_index * width +
                          (elapsed < width ? (int)elapsed : width - 1);
            /* Partial receiver counts never enter the verified sample. */
            double rate = ns_live_mbps(aggregate->previous, worker->window_index,
                                       elapsed, displayed);
            worker->test->on_progress(worker->direction, current,
                                      worker->plan.windows * width, rate);
        }
    }
    pthread_mutex_unlock(&aggregate->mutex);
}

static void aggregate_failure(window_aggregate_t *aggregate, const char *error)
{
    pthread_mutex_lock(&aggregate->mutex);
    snprintf(aggregate->last_error, sizeof(aggregate->last_error), "%s", error ? error : "request failed");
    pthread_mutex_unlock(&aggregate->mutex);
}

static void *window_worker_main(void *opaque)
{
    window_worker_t *worker = opaque;
    http_session_t *session = reuse_session(worker->test, &worker->test->transfers[worker->worker_index]);
    pthread_mutex_lock(&worker->control->mutex);
    if (++worker->control->ready == worker->plan.concurrency)
        pthread_cond_broadcast(&worker->control->condition);
    while (!worker->control->started) {
        pthread_cond_wait(&worker->control->condition, &worker->control->mutex);
    }
    pthread_mutex_unlock(&worker->control->mutex);

    if (!session->easy) {
        aggregate_failure(worker->aggregate, "failed to initialize worker HTTP session");
        return NULL;
    }
    http_activity_t activity = {.begin = load_begin, .end = load_end, .opaque = worker->activity};
    char profile[24];
    snprintf(profile, sizeof(profile), "window-%d", worker->window_index + 1);
    bool download = strcmp(worker->direction, "download") == 0;
    int request_index = 0;
    while (!atomic_load(&worker->control->stop) && !worker->test->aborted &&
           timing_monotonic_ms() < worker->control->stop_at) {
        int run = worker->worker_index * 1000000 + request_index++;
        throughput_sample_t sample;
        int error = download
                        ? measure_download_with_session(worker->test, session, profile,
                                                        worker->plan.chunk_bytes, run,
                                                        &activity, &sample)
                        : measure_upload_with_session(worker->test, session, profile,
                                                      worker->plan.chunk_bytes, run,
                                                      &activity, worker->aggregate->upload_window, &sample);
        if (error == ERR_OK) {
            aggregate_success(worker, &sample);
        } else {
            char worker_error[MAX_ERROR_LEN] = {0};
            copy_error(worker->test, worker_error, sizeof(worker_error));
            aggregate_failure(worker->aggregate, worker_error);
            if (!atomic_load(&worker->control->stop)) {
                timing_sleep_ms(10);
            }
        }
    }
    return NULL;
}

/* The window owner may still be waking up at stop_at. Do not let a
 * probe refused at that boundary replace a real overlap failure. */
static bool probe_window_closed(const window_control_t *control)
{
    return atomic_load(&control->stop) || timing_monotonic_ms() >= control->stop_at;
}

static void *loaded_probe_main(void *opaque)
{
    loaded_probe_task_t *task = opaque;
    http_session_t *session = reuse_session(task->test, &task->test->probes[0]);
    if (!session->easy) {
        task->error = ERR_MEMORY;
        snprintf(task->error_message, sizeof(task->error_message), "%s", "failed to initialize loaded-latency session");
        return NULL;
    }
    http_session_set_cancel(session, &task->control->stop);
    int max_attempts = task->count * 5;
    for (int attempt = 0; attempt < max_attempts && task->sample_count < task->count; attempt++) {
        if (probe_window_closed(task->control) || task->test->aborted) {
            break;
        }
        latency_sample_t sample;
        int error = measure_latency_with_session(task->test, session, task->condition,
                                                 attempt, &sample, task);
        if (error != ERR_OK) {
            if (probe_window_closed(task->control))
                break;
            copy_error(task->test, task->error_message, sizeof(task->error_message));
            continue;
        }
        bool overlap = task->before.active > 0 && task->after.active > 0 &&
                       task->before.gap_generation == task->after.gap_generation;
        if (!overlap) {
            snprintf(task->error_message, sizeof(task->error_message), "%s",
                     "probe did not remain inside a continuous load interval");
            if (attempt + 1 < max_attempts) {
                int64_t now = timing_monotonic_ms();
                task->next_at = now + (task->control->stop_at - now) / (max_attempts - attempt);
                task->after_gap = true;
            }
            continue;
        }
        sample.load_overlapped = true;
        sample.load_tracking_accurate = true;
        task->samples[task->sample_count++] = sample;
        if (task->test->on_progress) {
            task->test->on_progress("loaded-latency", task->sample_count, task->count, sample.rtt_ms);
        }
        if (task->sample_count < task->count && attempt + 1 < max_attempts) {
            task->next_at = timing_monotonic_ms() + LOADED_PROBE_SPACING_MS;
        }
    }
    http_session_set_cancel(session, NULL);
    if (task->sample_count < required_successful_runs(task->count)) {
        task->error = ERR_INCOMPLETE;
        if (!task->error_message[0]) {
            snprintf(task->error_message, sizeof(task->error_message), "%s",
                     "insufficient continuously-overlapped probes");
        }
    }
    return NULL;
}

static int run_window(speedtest_t *test, const char *direction, window_plan_t plan,
                      const throughput_sample_t *previous, int window_index,
                      bool with_loaded_latency, throughput_sample_t *window_sample,
                      latency_sample_t *loaded_samples, int *loaded_count)
{
    load_activity_t activity;
    load_activity_init(&activity, plan.concurrency);
    window_control_t control;
    memset(&control, 0, sizeof(control));
    pthread_mutex_init(&control.mutex, NULL);
    pthread_cond_init(&control.condition, NULL);
    atomic_init(&control.stop, false);
    window_aggregate_t aggregate;
    memset(&aggregate, 0, sizeof(aggregate));
    aggregate.previous = previous;
    if (test->live_windows && plan.concurrency > 1 && strcmp(direction, "upload") == 0) {
        unsigned char id[16];
        FILE *random = fopen("/dev/urandom", "rb");
        if (random) {
            if (fread(id, 1, sizeof(id), random) == sizeof(id)) {
                for (size_t i = 0; i < sizeof(id); i++)
                    snprintf(aggregate.upload_window + 2 * i, 3, "%02x", (unsigned)id[i]);
            }
            fclose(random);
        }
    }
    pthread_mutex_init(&aggregate.mutex, NULL);

    pthread_t workers[MAX_WINDOW_WORKERS];
    window_worker_t worker_args[MAX_WINDOW_WORKERS];
    int worker_count = 0;
    for (int index = 0; index < plan.concurrency; index++) {
        worker_args[index] = (window_worker_t){
            .test = test,
            .direction = direction,
            .plan = plan,
            .window_index = window_index,
            .worker_index = index,
            .activity = &activity,
            .control = &control,
            .aggregate = &aggregate,
        };
        if (pthread_create(&workers[index], NULL, window_worker_main, &worker_args[index]) != 0) {
            break;
        }
        worker_count++;
    }
    if (worker_count != plan.concurrency) {
        pthread_mutex_lock(&control.mutex);
        atomic_store(&control.stop, true);
        control.started = true;
        pthread_cond_broadcast(&control.condition);
        pthread_mutex_unlock(&control.mutex);
        for (int index = 0; index < worker_count; index++) {
            pthread_join(workers[index], NULL);
        }
        set_error(test, "started %d/%d %s window workers", worker_count, plan.concurrency, direction);
        pthread_mutex_destroy(&aggregate.mutex);
        pthread_cond_destroy(&control.condition);
        pthread_mutex_destroy(&control.mutex);
        load_activity_destroy(&activity);
        return ERR_NETWORK;
    }

    /* All workers must own a session and reach the gate before starting
     * the clock. No flow can submit a request before the broadcast. */
    pthread_mutex_lock(&control.mutex);
    while (control.ready < worker_count)
        pthread_cond_wait(&control.condition, &control.mutex);
    struct timespec window_start;
    timing_now(&window_start);
    int64_t stop_at = (int64_t)window_start.tv_sec * 1000 +
                      window_start.tv_nsec / 1000000 + plan.window_duration_ms;
    int64_t deadline = (int64_t)test->deadline.tv_sec * 1000 +
                       test->deadline.tv_nsec / 1000000;
    aggregate.started_ms = stop_at - plan.window_duration_ms;
    control.stop_at = stop_at < deadline ? stop_at : deadline;
    control.started = true;
    pthread_cond_broadcast(&control.condition);
    pthread_mutex_unlock(&control.mutex);

    loaded_probe_task_t probe_task;
    pthread_t probe_thread;
    bool probe_started = false;
    if (with_loaded_latency) {
        memset(&probe_task, 0, sizeof(probe_task));
        probe_task.test = test;
        probe_task.condition = direction;
        probe_task.count = plan.loaded_probe_count;
        probe_task.activity = &activity;
        probe_task.control = &control;
        probe_started = pthread_create(&probe_thread, NULL, loaded_probe_main, &probe_task) == 0;
        if (!probe_started) {
            atomic_store(&control.stop, true);
        }
    }

    if (!test->aborted && !atomic_load(&control.stop)) {
        timing_event_wait(&test->wake, control.stop_at);
    }
    pthread_mutex_lock(&activity.mutex);
    atomic_store(&control.stop, true);
    pthread_cond_signal(&activity.started);
    pthread_mutex_unlock(&activity.mutex);

    if (probe_started) {
        pthread_join(probe_thread, NULL);
    }
    for (int index = 0; index < worker_count; index++) {
        pthread_join(workers[index], NULL);
    }
    struct timespec window_end;
    timing_now(&window_end);

    pthread_mutex_lock(&aggregate.mutex);
    int64_t bytes = aggregate.bytes;
    int requests = aggregate.requests;
    char last_error[MAX_ERROR_LEN];
    snprintf(last_error, sizeof(last_error), "%s", aggregate.last_error);
    pthread_mutex_unlock(&aggregate.mutex);

    int error = ERR_OK;
    if (bytes <= 0 || requests == 0) {
        set_error(test, "%s window %d completed no verified requests%s%s",
                  direction, window_index + 1, last_error[0] ? ": " : "", last_error);
        error = ERR_INCOMPLETE;
    } else if (with_loaded_latency && (!probe_started || probe_task.error != ERR_OK)) {
        set_error(test, "%s loaded-latency window %d: %s", direction, window_index + 1,
                  probe_started ? probe_task.error_message : "failed to start probe worker");
        error = ERR_INCOMPLETE;
    } else {
        double duration_ms = timing_diff_ms(&window_start, &window_end);
        memset(window_sample, 0, sizeof(*window_sample));
        window_sample->ts = timing_now_ms();
        snprintf(window_sample->direction, sizeof(window_sample->direction), "%s", direction);
        window_sample->size_bytes = bytes;
        window_sample->duration_ms = duration_ms;
        window_sample->mbps = bytes_to_mbps(bytes, duration_ms);
        snprintf(window_sample->profile, sizeof(window_sample->profile), "%s", "window");
        window_sample->run_index = window_index;
        snprintf(window_sample->sample_kind, sizeof(window_sample->sample_kind), "%s", "window");
        window_sample->window_index = window_index;
        window_sample->has_window_index = true;
        window_sample->concurrency = plan.concurrency;
        window_sample->chunk_bytes = plan.chunk_bytes;
        window_sample->request_count = requests;
        snprintf(window_sample->timing_source, sizeof(window_sample->timing_source), "%s",
                 "aggregate-wall-clock");
        if (with_loaded_latency) {
            *loaded_count = probe_task.sample_count;
            for (int index = 0; index < probe_task.sample_count; index++) {
                loaded_samples[index] = probe_task.samples[index];
            }
        }
    }

    pthread_mutex_destroy(&aggregate.mutex);
    pthread_cond_destroy(&control.condition);
    pthread_mutex_destroy(&control.mutex);
    load_activity_destroy(&activity);
    return error;
}

static int run_direction(speedtest_t *test, const char *direction)
{
    int error = run_baseline(test, direction);
    if (error != ERR_OK) {
        return error;
    }
    const meta_t *meta = &test->results.meta;
    window_plan_t plan = speedtest_window_plan(median_baseline_speed(test, direction),
        stats_unloaded_p90(&test->results), meta->max_transfer_bytes,
        meta->max_concurrent_transfers_per_client, test->config->quick);
    /* The results array is fixed and each window joins before append. */
    const throughput_sample_t *windows = &test->results.throughput_samples[test->results.throughput_count];
    for (int window = 0; window < plan.windows; window++) {
        throughput_sample_t sample;
        latency_sample_t loaded[LOADED_PROBES_FULL];
        int loaded_count = 0;
        error = run_window(test, direction, plan, windows, window, window == plan.loaded_window,
                           &sample, loaded, &loaded_count);
        if (error != ERR_OK) {
            return error;
        }
        if ((error = append_throughput(test, &sample)) != ERR_OK) {
            return error;
        }
        for (int index = 0; index < loaded_count; index++) {
            if ((error = append_latency(test, &loaded[index])) != ERR_OK) {
                return error;
            }
        }
        if (test->on_progress) {
            int unit = test->live_windows ? plan.window_duration_ms : 1;
            double rate = sample.mbps;
            if (test->live_windows) {
                rate = window + 1 == plan.windows
                    ? stats_throughput_p90(&test->results, direction)
                    : ns_live_mbps(windows, window + 1, 0, 0);
            }
            test->on_progress(direction, (window + 1) * unit, plan.windows * unit, rate);
        }
        report_stage(test, REPORT_WINDOW);
    }
    return ERR_OK;
}

int speedtest_download(speedtest_t *test)
{
    return run_direction(test, "download");
}

int speedtest_upload(speedtest_t *test)
{
    return run_direction(test, "upload");
}

int speedtest_fetch_meta(speedtest_t *test)
{
    http_session_t *session = reuse_session(test, &test->probes[0]);
    if (!session->easy) {
        set_error(test, "failed to initialize metadata HTTP session");
        return ERR_MEMORY;
    }
    http_response_t response;
    int error = http_get_json(session, "/meta", META_BODY_LIMIT, &response);
    if (error != ERR_OK) {
        set_error(test, "metadata request failed: %s", http_session_error(session));
    } else if ((error = validate_status(test, session, &response, 200, "metadata request")) == ERR_OK &&
               !content_type_prefix(response.content_type, "application/json")) {
        set_error(test, "metadata returned unexpected content type %s", response.content_type);
        error = ERR_PROTOCOL;
    }
    if (error == ERR_OK && meta_from_json(response.body, &test->results.meta) != 0) {
        set_error(test, "failed to parse metadata response");
        error = ERR_PARSE;
    }
    http_response_free(&response);
    if (error != ERR_OK) {
        return error;
    }
    const meta_t *meta = &test->results.meta;
    if (meta->measurement_protocol_version < NETSPEED_MEASUREMENT_PROTOCOL_VERSION) {
        set_error(test, "server measurement protocol %d is too old; need version %d",
                  meta->measurement_protocol_version, NETSPEED_MEASUREMENT_PROTOCOL_VERSION);
        return ERR_PROTOCOL;
    }
    if (meta->max_transfer_bytes < BASELINE_LARGE_BYTES) {
        set_error(test, "server maximum transfer size %" PRId64 " is below the 1MB baseline",
                  meta->max_transfer_bytes);
        return ERR_PROTOCOL;
    }
    if (meta->max_concurrent_transfers_per_client < 2) {
        set_error(test, "server per-client transfer limit %d is too low; need at least 2",
                  meta->max_concurrent_transfers_per_client);
        return ERR_PROTOCOL;
    }
    if (!test->config->download_only &&
        meta->upload_receipt_version < NETSPEED_UPLOAD_RECEIPT_VERSION) {
        set_error(test, "server does not support verified upload receipts version %d",
                  NETSPEED_UPLOAD_RECEIPT_VERSION);
        return ERR_PROTOCOL;
    }
    char transport_error[MAX_ERROR_LEN] = {0};
    int transport_status = measurement_negotiate(
        &meta->measurement_capabilities, test->config,
        &test->results.meta.measurement_selection, transport_error,
        sizeof(transport_error));
    if (transport_status != ERR_OK) {
        set_error(test, "HTTP measurement transport negotiation failed: %s",
                  transport_error);
        return transport_status;
    }
    test->results.meta.measurement_selection_present = true;
    return ERR_OK;
}

int speedtest_packet_loss(speedtest_t *test)
{
    test->results.packet_loss_present = true;
    packet_loss_config_t config = {
        .no_turn = test->results.meta.turn_relay_unconfigured,
        .http = &test->http,
        .server_frame_version = test->results.meta.packet_loss_frame_version,
        .server_negotiated = test->results.meta.packet_loss_negotiated,
        .deadline = test->deadline,
        .aborted = &test->aborted,
        .progress = test->on_progress,
        .wake = &test->wake,
    };
    char error[MAX_ERROR_LEN] = {0};
    if (test->live_windows) test->on_progress("packet path", 0, 1, 0);
    int result = packet_loss_run(&config, &test->results.packet_loss, error, sizeof(error));
    if (result != ERR_OK) {
        memset(&test->results.packet_loss, 0, sizeof(test->results.packet_loss));
        test->results.packet_loss.unavailable = true;
        snprintf(test->results.packet_loss.reason, sizeof(test->results.packet_loss.reason),
                 "%.255s", error[0] ? error : "packet-loss test failed");
        return ERR_OK;
    }
    return ERR_OK;
}

void speedtest_init(speedtest_t *test, config_t *config)
{
    memset(test, 0, sizeof(*test));
    pthread_mutex_init(&test->error_mutex, NULL);
    pthread_mutex_init(&test->websocket_latency_mutex, NULL);
    timing_event_init(&test->wake);
    test->config = config;
    struct timespec now;
    timing_now(&now);
    int64_t timeout_ms = config->timeout_ms > 0 ? config->timeout_ms : DEFAULT_TEST_TIMEOUT_MS;
    test->deadline = now;
    test->deadline.tv_sec += timeout_ms / 1000;
    test->deadline.tv_nsec += (long)(timeout_ms % 1000) * 1000000L;
    if (test->deadline.tv_nsec >= 1000000000L) {
        test->deadline.tv_sec++;
        test->deadline.tv_nsec -= 1000000000L;
    }
    long request_timeout = timeout_ms > 120000 ? 120000L : (long)timeout_ms;
    if (request_timeout < 1000) {
        request_timeout = 1000;
    }
    http_client_init(&test->http, config->server_url, config->access_token,
                     request_timeout, &test->aborted);
    websocket_ping_session_init(&test->websocket_latency, &test->http);
}

void speedtest_set_progress(speedtest_t *test, progress_fn progress)
{
    test->on_progress = progress;
}

void speedtest_abort(speedtest_t *test)
{
    if (test) {
        test->aborted = 1;
        timing_event_signal(&test->wake);
    }
}

void speedtest_cleanup(speedtest_t *test)
{
    if (test) {
        pthread_mutex_lock(&test->websocket_latency_mutex);
        websocket_ping_session_cleanup(&test->websocket_latency);
        pthread_mutex_unlock(&test->websocket_latency_mutex);
        for (int index = 0; index < LATENCY_BATCH_SIZE; index++) {
            http_session_cleanup(&test->probes[index]);
        }
        for (int index = 0; index < MAX_WINDOW_WORKERS; index++) {
            http_session_cleanup(&test->transfers[index]);
        }
        pthread_mutex_destroy(&test->websocket_latency_mutex);
        pthread_mutex_destroy(&test->error_mutex);
        timing_event_close(&test->wake);
    }
}

const results_t *speedtest_results(const speedtest_t *test)
{
    return &test->results;
}

const char *speedtest_error(const speedtest_t *test)
{
    return test && test->last_error[0] ? test->last_error : "speed test failed";
}

int speedtest_run(speedtest_t *test)
{
    if (test->wake.read_fd < 0) {
        set_error(test, "cannot create measurement notification pipe");
        return ERR_NETWORK;
    }
    results_t *results = &test->results;
    memset(results, 0, sizeof(*results));
    snprintf(results->server_url, sizeof(results->server_url), "%s", test->config->server_url);
    results->timestamp = timing_now_ms();
    results->start_time = results->timestamp;
    timing_format_rfc3339_ms(results->start_time, results->start_time_rfc3339,
                             sizeof(results->start_time_rfc3339));

    report_stage(test, REPORT_START);
    if (test->live_windows) test->on_progress("metadata", 0, 1, 0);
    int error = speedtest_fetch_meta(test);
    if (error != ERR_OK) {
        return error;
    }
    report_stage(test, REPORT_META);
    error = speedtest_latency(test, "unloaded", LATENCY_PROBES_FULL);
    if (error != ERR_OK) {
        return error;
    }
    report_stage(test, REPORT_IDLE);
    if (!test->config->upload_only) {
        error = speedtest_download(test);
        if (error != ERR_OK) {
            return error;
        }
    }
    report_stage(test, REPORT_DOWNLOAD);
    if (!test->config->download_only) {
        error = speedtest_upload(test);
        if (error != ERR_OK) {
            return error;
        }
    }
    report_stage(test, REPORT_UPLOAD);
    if (!test->config->skip_packet_loss) {
        (void)speedtest_packet_loss(test);
    }
    calculate_summary(results);
    calculate_quality(results);
    results->end_time = timing_now_ms();
    timing_format_rfc3339_ms(results->end_time, results->end_time_rfc3339,
                             sizeof(results->end_time_rfc3339));
    assess_test_confidence(results, test->config);
    return ERR_OK;
}
