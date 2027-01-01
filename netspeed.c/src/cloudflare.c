#define _POSIX_C_SOURCE 200809L
#include "cloudflare.h"
#include "json.h"
#include "report.h"
#include "progress.h"
#include "timing.h"

#include <curl/curl.h>
#include <ctype.h>
#include <errno.h>
#include <inttypes.h>
#include <limits.h>
#include <math.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <time.h>
#include <unistd.h>
#include <zlib.h>

#ifdef NS_HAVE_LIBDATACHANNEL
#include <rtc/rtc.h>
#endif

#define CF_TRANSPORT_PROBE_BYTES (64U * 1024U)
#define CF_CAPTURE_BUDGET (64U * 1024U)
#define CF_CAPTURE_RANGES 4
#define CF_MAX_PROTOCOLS 4
#define CF_MAX_WORKERS 4
#define CF_RATE_LIMIT "HTTP 429: service rate limit reached"
#define CF_MAX_RESPONSE_BODY (1024U * 1024U)
#define CF_LATENCY_ATTEMPTS 4
#define CF_SERVER_TIMING_MIN_MS 0.01

typedef struct {
    const char *provider;
    const char *server;
    const char *token;
    const char *turn_credentials_url;
    const char *turn_url;
    const char *turn_username;
    const char *turn_credential;
    const char *download_payload;
    const char *download_framing;
    const char *download_flush;
    size_t download_chunk_bytes;
    bool provider_explicit;
    bool json;
    bool quiet;
    bool verbose;
    bool no_spinner;
    bool text_mode;
    bool progress;
    int64_t started_ms;
    double started;
    bool csv;
    bool quick;
    bool download_only;
    bool upload_only;
    bool skip_packet;
    bool insecure;
    long timeout_ms;
    double deadline;
    atomic_bool *rate_limited;
} cf_options;

typedef struct {
    char *data;
    size_t len;
    size_t cap;
} buffer;

typedef struct {
    double *v;
    size_t n;
    size_t cap;
} doubles;

typedef struct {
    uint64_t start;
    size_t length;
    size_t destination;
    size_t filled;
} capture_range;

typedef struct {
    uint64_t expected;
    uint64_t offset;
    unsigned char data[CF_CAPTURE_BUDGET];
    capture_range ranges[CF_CAPTURE_RANGES];
    size_t range_count;
    size_t captured;
} distributed_capture;

typedef struct {
    long status;
    int64_t content_length;
    int64_t upload_bytes;
    bool upload_bytes_present;
    bool invalid_upload_bytes;
    int64_t chunk_bytes;
    bool chunk_bytes_header_present;
    bool invalid_chunk_bytes_header;
    bool flush_present;
    bool flush;
    bool invalid_flush_header;
    char content_encoding[64];
    char cache_control[256];
    char transfer_encoding[128];
    char x_accel_buffering[64];
    char payload[32];
    char framing[32];
    char server_timing[1024];
    char http_protocol[16];
    bool cloudflare_fingerprint;
    uint64_t body_bytes;
    long new_connections;
    bool connection_reused;
    double request_to_first_byte_ms;
    double total_ms;
    double pretransfer_ms;
} cf_response;

typedef struct {
    CURL *easy;
    const cf_options *options;
    char error[CURL_ERROR_SIZE];
    struct load_state *load;
    double window_until;
    bool window_upload;
    uint64_t window_bytes;
} cf_http_session;

typedef struct {
    buffer *buffer_body;
    size_t buffer_limit;
    distributed_capture *capture;
    int64_t exact_body_bytes;
    uint64_t received;
    bool overflow;
} cf_write_state;

typedef struct {
    cf_response *response;
} cf_header_state;

typedef struct {
    uint64_t remaining;
    uint64_t read;
} upload_src;

typedef struct {
    char capability_source[32];
    bool provider_defaults_only;
    bool private_transport_discriminators_sent;
    char download_path[32];
    char upload_path[32];
    char latency_path[32];
    char bytes_parameter[16];
    char upload_payload[24];

    char requested_payload[16];
    char selected_payload[16];
    char payload_evidence[192];
    char requested_framing[16];
    char selected_framing[16];
    char framing_evidence[192];
    size_t requested_chunk_bytes;
    bool chunk_bytes_present;
    size_t chunk_bytes;
    char chunk_evidence[96];
    char requested_flush[16];
    bool flush_present;
    bool flush;
    char flush_evidence[96];

    bool transport_compression_disabled;
    char request_accept_encoding[32];
    char request_cache_control[64];
    char request_pragma[32];
    char upload_content_encoding[32];
    char response_content_encoding[64];
    bool response_no_store;
    bool response_no_transform;
    bool proxy_buffer_suppression_observed;
} cf_transport;

typedef struct {
    bool available;
    double mbps;
    uint64_t window_bytes;
    double window_seconds;
    int workers;
    size_t request_bytes;
    doubles samples;
    const char *evidence;
    char error[256];
} speed_result;

typedef struct {
    bool available;
    double median;
    double p90;
    double jitter;
    doubles samples;
    bool connection_reused;
    int warm_samples;
    int warmup_requests;
    int discarded_cold_attempts;
    int server_timing_adjusted_samples;
    char protocols[CF_MAX_PROTOCOLS][16];
    int protocol_count;
    char error[256];
} latency_result;

typedef struct {
    bool available;
    int sent;
    int received;
    int lost;
    double loss;
    char reason[192];
} packet_result;

typedef struct load_state {
    const cf_options *options;
    const cf_transport *transport;
    bool upload;
    size_t warmup_bytes;
    double warmup_mbps, planned_mbps;
    double idle_ms;
    int ready, finished;
    bool released;
    bool has_bytes;
    pthread_cond_t changed;
    size_t bytes;
    double started, until, last_progress;
    uint64_t completed;
    doubles samples;
    pthread_mutex_t mutex;
    bool failed;
    char error[256];
} load_state;

typedef struct {
    const cf_transport *transport;
    cf_http_session *http;
    int warmup_requests;
    int discarded_cold_attempts;
    int server_timing_adjusted_samples;
    char protocols[CF_MAX_PROTOCOLS][16];
    int protocol_count;
} cf_latency_session;

enum {
    CF_OK = 0,
    CF_ERROR = -1,
    CF_CONTROL_ERROR = -2,
    CF_PROTOCOL_ERROR = -3
};

static double mono(void)
{
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) {
        return 0;
    }
    return (double)ts.tv_sec + (double)ts.tv_nsec / 1e9;
}

static void sleep_us(long microseconds)
{
    struct timespec ts;
    ts.tv_sec = microseconds / 1000000;
    ts.tv_nsec = (microseconds % 1000000) * 1000;
    while (nanosleep(&ts, &ts) != 0 && errno == EINTR) {
    }
}

static int dpush(doubles *values, double value)
{
    if (values->n == values->cap) {
        size_t capacity = values->cap ? values->cap * 2 : 16;
        double *next = realloc(values->v, capacity * sizeof(*next));
        if (!next) {
            return -1;
        }
        values->v = next;
        values->cap = capacity;
    }
    values->v[values->n++] = value;
    return 0;
}

static int compare_double(const void *left, const void *right)
{
    double a = *(const double *)left;
    double b = *(const double *)right;
    return (a > b) - (a < b);
}

static double percentile(const doubles *values, double fraction)
{
    if (!values->n) {
        return NAN;
    }
    double *sorted = malloc(values->n * sizeof(*sorted));
    if (!sorted) {
        return NAN;
    }
    memcpy(sorted, values->v, values->n * sizeof(*sorted));
    qsort(sorted, values->n, sizeof(*sorted), compare_double);
    double position = fraction * (double)(values->n - 1);
    double floor_position = floor(position);
    double ceil_position = ceil(position);
    double result = sorted[(size_t)floor_position];
    if (ceil_position != floor_position) {
        result += (sorted[(size_t)ceil_position] - result) *
                  (position - floor_position);
    }
    free(sorted);
    return result;
}

static bool contains_ci(const char *haystack, const char *needle)
{
    if (!haystack || !needle) {
        return false;
    }
    size_t needle_length = strlen(needle);
    if (!needle_length) {
        return true;
    }
    for (; *haystack; haystack++) {
        size_t index = 0;
        while (index < needle_length && haystack[index] &&
               tolower((unsigned char)haystack[index]) ==
                   tolower((unsigned char)needle[index])) {
            index++;
        }
        if (index == needle_length) {
            return true;
        }
    }
    return false;
}

static bool header_has_directive(const char *value, const char *target)
{
    if (!value || !target) {
        return false;
    }
    size_t target_length = strlen(target);
    const char *cursor = value;
    while (*cursor) {
        while (*cursor == ',' || isspace((unsigned char)*cursor)) {
            cursor++;
        }
        const char *end = cursor;
        while (*end && *end != ',') {
            end++;
        }
        const char *trimmed_end = end;
        while (trimmed_end > cursor &&
               isspace((unsigned char)trimmed_end[-1])) {
            trimmed_end--;
        }
        if ((size_t)(trimmed_end - cursor) == target_length &&
            strncasecmp(cursor, target, target_length) == 0) {
            return true;
        }
        cursor = end;
    }
    return false;
}

/* Compare only the authority host, never a path or a query parameter. */
static bool cloudflare_host(const char *server, bool public_speed_only)
{
    const char *host = strstr(server, "://");
    if (!host) return false;
    host += 3;
    size_t len = strcspn(host, "/?#");
    const char *at = memchr(host, '@', len);
    if (at) host = at + 1;
    len = strcspn(host, ":/?#");
    if (len && host[len - 1] == '.') len--;
    if (public_speed_only)
        return len == strlen("speed.cloudflare.com") &&
               !strncasecmp(host, "speed.cloudflare.com", len);
    size_t suffix = strlen(".cloudflare.com");
    return len > suffix && (!strncasecmp(host + len - suffix, ".cloudflare.com", suffix) ||
                            !strncasecmp(host + len - suffix, ".cloudflare.net", suffix));
}

static bool has_netspeed_marker(const char *document)
{
    return document &&
           (strstr(document, "measurementProtocolVersion") ||
            strstr(document, "measurementApiVersion") ||
            strstr(document, "uploadReceiptVersion") ||
            strstr(document, "maxTransferBytes"));
}

static char *join_url(const char *base, const char *path, const char *query)
{
    size_t needed = strlen(base) + strlen(path) +
                    (query ? strlen(query) : 0) + 4;
    char *output = malloc(needed);
    if (!output) {
        return NULL;
    }
    size_t base_length = strlen(base);
    snprintf(output, needed, "%s%s%s%s", base,
             base_length && base[base_length - 1] == '/' ? "" : "/",
             path[0] == '/' ? path + 1 : path, query ? query : "");
    return output;
}

static int buffer_append(buffer *output, const void *data, size_t length,
                         size_t limit)
{
    if (!output || length > limit || output->len > limit - length) {
        return -1;
    }
    size_t needed = output->len + length + 1;
    if (needed > output->cap) {
        size_t capacity = output->cap ? output->cap * 2 : 4096;
        while (capacity < needed) {
            if (capacity > limit / 2) {
                capacity = limit + 1;
                break;
            }
            capacity *= 2;
        }
        char *next = realloc(output->data, capacity);
        if (!next) {
            return -1;
        }
        output->data = next;
        output->cap = capacity;
    }
    memcpy(output->data + output->len, data, length);
    output->len += length;
    output->data[output->len] = '\0';
    return 0;
}

#ifdef NS_HAVE_LIBDATACHANNEL
static size_t write_buf(char *pointer, size_t size, size_t count, void *opaque)
{
    buffer *output = opaque;
    if (size && count > SIZE_MAX / size) {
        return 0;
    }
    size_t length = size * count;
    return buffer_append(output, pointer, length, CF_MAX_RESPONSE_BODY) == 0
               ? length
               : 0;
}
#endif

static void capture_init(distributed_capture *capture, uint64_t expected)
{
    memset(capture, 0, sizeof(*capture));
    capture->expected = expected;
    if (expected == 0) {
        return;
    }
    if (expected <= CF_CAPTURE_BUDGET) {
        capture->range_count = 1;
        capture->ranges[0].start = 0;
        capture->ranges[0].length =
            (size_t)(expected < CF_CAPTURE_BUDGET ? expected : CF_CAPTURE_BUDGET);
        return;
    }

    size_t window = CF_CAPTURE_BUDGET / CF_CAPTURE_RANGES;
    uint64_t centers[CF_CAPTURE_RANGES] = {
        0,
        expected / 3,
        (expected * 2) / 3,
        expected - window,
    };
    for (size_t index = 0; index < CF_CAPTURE_RANGES; index++) {
        uint64_t start = centers[index];
        if (index == 1 || index == 2) {
            start = start > window / 2 ? start - window / 2 : 0;
        }
        if (start + window > expected) {
            start = expected - window;
        }
        capture->ranges[index].start = start;
        capture->ranges[index].length = window;
        capture->ranges[index].destination = index * window;
    }
    capture->range_count = CF_CAPTURE_RANGES;
}

static void capture_feed(distributed_capture *capture, const unsigned char *data,
                         size_t length)
{
    if (!capture || !length) {
        return;
    }
    uint64_t chunk_start = capture->offset;
    uint64_t chunk_end = chunk_start + length;
    for (size_t index = 0; index < capture->range_count; index++) {
        capture_range *range = &capture->ranges[index];
        uint64_t range_start = range->start;
        uint64_t range_end = range_start + range->length;
        uint64_t overlap_start = chunk_start > range_start ? chunk_start : range_start;
        uint64_t overlap_end = chunk_end < range_end ? chunk_end : range_end;
        if (overlap_start >= overlap_end) {
            continue;
        }
        size_t source_offset = (size_t)(overlap_start - chunk_start);
        size_t range_offset = (size_t)(overlap_start - range_start);
        size_t copy_length = (size_t)(overlap_end - overlap_start);
        memcpy(capture->data + range->destination + range_offset,
               data + source_offset, copy_length);
        range->filled += copy_length;
        capture->captured += copy_length;
    }
    capture->offset = chunk_end;
}

static bool capture_complete(const distributed_capture *capture)
{
    if (!capture) {
        return false;
    }
    for (size_t index = 0; index < capture->range_count; index++) {
        if (capture->ranges[index].filled != capture->ranges[index].length) {
            return false;
        }
    }
    return true;
}

static size_t capture_compact(distributed_capture *capture)
{
    size_t destination = 0;
    for (size_t index = 0; index < capture->range_count; index++) {
        capture_range *range = &capture->ranges[index];
        if (range->destination != destination) {
            memmove(capture->data + destination,
                    capture->data + range->destination, range->length);
        }
        destination += range->length;
    }
    return destination;
}

static void response_init(cf_response *response)
{
    memset(response, 0, sizeof(*response));
    response->content_length = -1;
    response->chunk_bytes = -1;
    response->new_connections = -1;
    snprintf(response->http_protocol, sizeof(response->http_protocol), "%s",
             "unknown");
}

static char *trim_header_value(char *value)
{
    while (*value && isspace((unsigned char)*value)) {
        value++;
    }
    char *end = value + strlen(value);
    while (end > value && isspace((unsigned char)end[-1])) {
        *--end = '\0';
    }
    return value;
}

static bool append_header_value(char *destination, size_t capacity,
                                const char *value)
{
    if (!destination || capacity == 0 || !value) {
        return false;
    }
    size_t length = strnlen(destination, capacity);
    if (length >= capacity) {
        return false;
    }
    size_t separator = length ? 2 : 0;
    size_t value_length = strlen(value);
    if (separator > capacity - 1 - length ||
        value_length > capacity - 1 - length - separator) {
        return false;
    }
    if (separator) {
        destination[length++] = ',';
        destination[length++] = ' ';
    }
    memcpy(destination + length, value, value_length + 1);
    return true;
}

static bool parse_nonnegative_int64(const char *value, int64_t *destination)
{
    errno = 0;
    char *end = NULL;
    long long parsed = strtoll(value, &end, 10);
    if (errno != 0 || !end || *end != '\0' || parsed < 0) {
        return false;
    }
    *destination = (int64_t)parsed;
    return true;
}

static size_t cf_header_callback(char *pointer, size_t size, size_t count,
                                 void *opaque)
{
    cf_header_state *state = opaque;
    if (size && count > SIZE_MAX / size) {
        return 0;
    }
    size_t length = size * count;
    if (!length) {
        return 0;
    }
    /* CONNECT and informational responses can precede the final headers. */
    if (length >= 5 && memcmp(pointer, "HTTP/", 5) == 0) {
        response_init(state->response);
        return length;
    }
    if (length >= 4096) {
        return 0;
    }
    char line[4096];
    memcpy(line, pointer, length);
    line[length] = '\0';
    char *colon = strchr(line, ':');
    if (!colon) {
        return length;
    }
    *colon = '\0';
    char *value = trim_header_value(colon + 1);
    cf_response *response = state->response;
    if (strcasecmp(line, "Content-Length") == 0) {
        (void)parse_nonnegative_int64(value, &response->content_length);
    } else if (strcasecmp(line, "cf-meta-upload-bytes") == 0) {
        if (response->upload_bytes_present || !*value ||
            strspn(value, "0123456789") != strlen(value) ||
            !parse_nonnegative_int64(value, &response->upload_bytes))
            response->invalid_upload_bytes = true;
        response->upload_bytes_present = true;
    } else if (strcasecmp(line, "Content-Encoding") == 0) {
        if (!append_header_value(response->content_encoding,
                                 sizeof(response->content_encoding), value)) {
            return 0;
        }
    } else if (strcasecmp(line, "Cache-Control") == 0) {
        if (!append_header_value(response->cache_control,
                                 sizeof(response->cache_control), value)) {
            return 0;
        }
    } else if (strcasecmp(line, "Transfer-Encoding") == 0) {
        if (!append_header_value(response->transfer_encoding,
                                 sizeof(response->transfer_encoding), value)) {
            return 0;
        }
    } else if (strcasecmp(line, "X-Accel-Buffering") == 0) {
        snprintf(response->x_accel_buffering,
                 sizeof(response->x_accel_buffering), "%s", value);
    } else if (strcasecmp(line, "X-Netspeed-Payload") == 0) {
        snprintf(response->payload, sizeof(response->payload), "%s", value);
    } else if (strcasecmp(line, "X-Netspeed-Framing") == 0) {
        snprintf(response->framing, sizeof(response->framing), "%s", value);
    } else if (strcasecmp(line, "X-Netspeed-Chunk-Bytes") == 0) {
        response->chunk_bytes_header_present = true;
        if (!parse_nonnegative_int64(value, &response->chunk_bytes) ||
            response->chunk_bytes == 0) {
            response->invalid_chunk_bytes_header = true;
        }
    } else if (strcasecmp(line, "X-Netspeed-Flush") == 0) {
        if (strcasecmp(value, "true") == 0) {
            response->flush_present = true;
            response->flush = true;
        } else if (strcasecmp(value, "false") == 0) {
            response->flush_present = true;
            response->flush = false;
        } else {
            response->invalid_flush_header = true;
        }
    } else if (strcasecmp(line, "Server-Timing") == 0) {
        if (!append_header_value(response->server_timing,
                                 sizeof(response->server_timing), value)) {
            return 0;
        }
    }
    if (strncasecmp(line, "CF-", 3) == 0 ||
        (strcasecmp(line, "Server") == 0 && contains_ci(value, "cloudflare"))) {
        response->cloudflare_fingerprint = true;
    }
    return length;
}

static size_t cf_write_callback(char *pointer, size_t size, size_t count,
                                void *opaque)
{
    cf_write_state *state = opaque;
    if (size && count > SIZE_MAX / size) {
        state->overflow = true;
        return 0;
    }
    size_t length = size * count;
    if (!length) {
        return 0;
    }
    if (state->received > UINT64_MAX - length) {
        state->overflow = true;
        return 0;
    }
    state->received += length;
    if (state->exact_body_bytes >= 0 &&
        state->received > (uint64_t)state->exact_body_bytes) {
        state->overflow = true;
        return 0;
    }
    if (state->exact_body_bytes < 0 && state->buffer_limit > 0 &&
        state->received > state->buffer_limit) {
        state->overflow = true;
        return 0;
    }
    if (state->buffer_body &&
        buffer_append(state->buffer_body, pointer, length,
                      state->buffer_limit) != 0) {
        state->overflow = true;
        return 0;
    }
    capture_feed(state->capture, (const unsigned char *)pointer, length);
    return length;
}

static size_t read_ascii_zero(char *pointer, size_t size, size_t count,
                              void *opaque)
{
    upload_src *source = opaque;
    if (size && count > SIZE_MAX / size) {
        return CURL_READFUNC_ABORT;
    }
    size_t capacity = size * count;
    if (!source->remaining || !capacity) {
        return 0;
    }
    if ((uint64_t)capacity > source->remaining) {
        capacity = (size_t)source->remaining;
    }
    memset(pointer, '0', capacity);
    source->remaining -= capacity;
    source->read += capacity;
    return capacity;
}

static struct curl_slist *append_header(struct curl_slist *headers,
                                        const char *value, bool *ok)
{
    struct curl_slist *next = curl_slist_append(headers, value);
    if (!next) {
        *ok = false;
        curl_slist_free_all(headers);
        return NULL;
    }
    return next;
}

static struct curl_slist *measurement_headers(const cf_options *options,
                                              bool upload)
{
    struct curl_slist *headers = NULL;
    bool ok = true;
    headers = append_header(headers, "Accept: */*", &ok);
    if (!ok) return NULL;
    headers = append_header(headers, "Accept-Encoding: identity", &ok);
    if (!ok) return NULL;
    headers = append_header(headers, "Cache-Control: no-store, no-transform", &ok);
    if (!ok) return NULL;
    headers = append_header(headers, "Pragma: no-cache", &ok);
    if (!ok) return NULL;
    headers = append_header(headers, "Expect:", &ok);
    if (!ok) return NULL;
    if (upload) {
        headers = append_header(headers, "Content-Type: application/octet-stream", &ok);
        if (!ok) return NULL;
        headers = append_header(headers, "Content-Encoding: identity", &ok);
        if (!ok) return NULL;
    }
    if (options->token && *options->token) {
        size_t needed = strlen(options->token) + 32;
        char *authorization = malloc(needed);
        if (!authorization) {
            curl_slist_free_all(headers);
            return NULL;
        }
        snprintf(authorization, needed, "Authorization: Bearer %s",
                 options->token);
        headers = append_header(headers, authorization, &ok);
        free(authorization);
        if (!ok) return NULL;
    }
    return headers;
}

static void cf_http_session_init(cf_http_session *session,
                                 const cf_options *options)
{
    memset(session, 0, sizeof(*session));
    session->options = options;
    session->easy = curl_easy_init();
}

static void cf_http_session_cleanup(cf_http_session *session)
{
    if (session && session->easy) {
        curl_easy_cleanup(session->easy);
    }
    if (session) {
        memset(session, 0, sizeof(*session));
    }
}

/* libcurl does not apply the curl command's CA environment overrides. */
static void configure_tls(CURL *easy, const cf_options *options)
{
    const char *ca = getenv("SSL_CERT_FILE");
    if (ca && *ca)
        curl_easy_setopt(easy, CURLOPT_CAINFO, ca);
    curl_easy_setopt(easy, CURLOPT_SSL_VERIFYPEER, options->insecure ? 0L : 1L);
    curl_easy_setopt(easy, CURLOPT_SSL_VERIFYHOST, options->insecure ? 0L : 2L);
}

static const char *http_protocol_name(long version)
{
    switch (version) {
    case CURL_HTTP_VERSION_1_0:
        return "HTTP/1.0";
    case CURL_HTTP_VERSION_1_1:
        return "HTTP/1.1";
#if LIBCURL_VERSION_NUM >= 0x072100
    case CURL_HTTP_VERSION_2_0:
        return "HTTP/2";
#endif
#if LIBCURL_VERSION_NUM >= 0x074200
    case CURL_HTTP_VERSION_3:
        return "HTTP/3";
#endif
    default:
        return "unknown";
    }
}

static int track_window_progress(void *opaque, curl_off_t download_total,
                                 curl_off_t downloaded, curl_off_t upload_total,
                                 curl_off_t uploaded)
{
    (void)download_total;
    (void)upload_total;
    cf_http_session *session = opaque;
    if (session->window_until > 0 && mono() < session->window_until) {
        curl_off_t bytes = session->window_upload ? uploaded : downloaded;
        if (bytes > 0 && !session->window_bytes && session->load) {
            load_state *state = session->load;
            pthread_mutex_lock(&state->mutex);
            if (!state->has_bytes) {
                state->has_bytes = true;
                pthread_cond_broadcast(&state->changed);
            }
            pthread_mutex_unlock(&state->mutex);
        }
        if (bytes > 0) session->window_bytes = (uint64_t)bytes;
    }
    return 0;
}

static long remaining_timeout_ms(const cf_options *options)
{
    double remaining = options->deadline > 0
                           ? (options->deadline - mono()) * 1000.0
                           : (double)options->timeout_ms;
    if (remaining < 1) return 1;
    return (long)ceil(remaining);
}

static int cf_http_request(cf_http_session *session, const char *method,
                           const char *path, const char *query,
                           uint64_t upload_bytes, int64_t exact_body_bytes,
                           buffer *body, size_t body_limit,
                           distributed_capture *capture,
                           cf_response *response)
{
    if (!session || !session->easy || !session->options || !method ||
        !path || !response) {
        return CF_ERROR;
    }
    response_init(response);
    if (atomic_load(session->options->rate_limited)) {
        snprintf(session->error, sizeof(session->error), "%s", CF_RATE_LIMIT);
        return CF_ERROR;
    }
    if (session->options->deadline > 0 && mono() >= session->options->deadline) {
        snprintf(session->error, sizeof(session->error), "%s", "test timeout expired");
        return CF_ERROR;
    }
    char *url = join_url(session->options->server, path, query);
    if (!url) {
        snprintf(session->error, sizeof(session->error), "%s",
                 "request URL allocation failed");
        return CF_ERROR;
    }
    bool upload = strcmp(method, "POST") == 0;
    struct curl_slist *headers = measurement_headers(session->options, upload);
    if (!headers) {
        free(url);
        snprintf(session->error, sizeof(session->error), "%s",
                 "request header allocation failed");
        return CF_ERROR;
    }

    cf_write_state write_state = {
        .buffer_body = body,
        .buffer_limit = body_limit,
        .capture = capture,
        .exact_body_bytes = exact_body_bytes,
    };
    cf_header_state header_state = {.response = response};
    upload_src upload_source = {.remaining = upload_bytes};

    CURL *easy = session->easy;
    curl_easy_reset(easy);
    memset(session->error, 0, sizeof(session->error));
    curl_easy_setopt(easy, CURLOPT_ERRORBUFFER, session->error);
    curl_easy_setopt(easy, CURLOPT_URL, url);
    curl_easy_setopt(easy, CURLOPT_HTTPHEADER, headers);
    curl_easy_setopt(easy, CURLOPT_FOLLOWLOCATION, 0L);
    curl_easy_setopt(easy, CURLOPT_NOSIGNAL, 1L);
    curl_easy_setopt(easy, CURLOPT_TIMEOUT_MS, remaining_timeout_ms(session->options));
    curl_easy_setopt(easy, CURLOPT_CONNECTTIMEOUT_MS, remaining_timeout_ms(session->options));
    session->window_bytes = 0;
    session->window_upload = upload;
    curl_easy_setopt(easy, CURLOPT_NOPROGRESS, 0L);
    curl_easy_setopt(easy, CURLOPT_XFERINFOFUNCTION, track_window_progress);
    curl_easy_setopt(easy, CURLOPT_XFERINFODATA, session);
    curl_easy_setopt(easy, CURLOPT_TCP_NODELAY, 1L);
    curl_easy_setopt(easy, CURLOPT_TCP_KEEPALIVE, 1L);
    curl_easy_setopt(easy, CURLOPT_FORBID_REUSE, 0L);
    curl_easy_setopt(easy, CURLOPT_FRESH_CONNECT, 0L);
    curl_easy_setopt(easy, CURLOPT_MAXCONNECTS, 1L);
    curl_easy_setopt(easy, CURLOPT_ACCEPT_ENCODING, "identity");
    curl_easy_setopt(easy, CURLOPT_HTTP_CONTENT_DECODING, 0L);
    configure_tls(easy, session->options);
    curl_easy_setopt(easy, CURLOPT_WRITEFUNCTION, cf_write_callback);
    curl_easy_setopt(easy, CURLOPT_WRITEDATA, &write_state);
    curl_easy_setopt(easy, CURLOPT_HEADERFUNCTION, cf_header_callback);
    curl_easy_setopt(easy, CURLOPT_HEADERDATA, &header_state);

    if (upload) {
        curl_easy_setopt(easy, CURLOPT_POST, 1L);
        curl_easy_setopt(easy, CURLOPT_READFUNCTION, read_ascii_zero);
        curl_easy_setopt(easy, CURLOPT_READDATA, &upload_source);
        curl_easy_setopt(easy, CURLOPT_POSTFIELDSIZE_LARGE,
                         (curl_off_t)upload_bytes);
    } else {
        curl_easy_setopt(easy, CURLOPT_HTTPGET, 1L);
    }

    CURLcode curl_status = curl_easy_perform(easy);
    double pretransfer = 0;
    double first_byte = 0;
    double total = 0;
    curl_easy_getinfo(easy, CURLINFO_PRETRANSFER_TIME, &pretransfer);
    curl_easy_getinfo(easy, CURLINFO_STARTTRANSFER_TIME, &first_byte);
    curl_easy_getinfo(easy, CURLINFO_TOTAL_TIME, &total);
    response->request_to_first_byte_ms = (first_byte - pretransfer) * 1000.0;
    response->total_ms = total * 1000.0;
    response->pretransfer_ms = pretransfer * 1000.0;
    curl_easy_getinfo(easy, CURLINFO_RESPONSE_CODE, &response->status);
    curl_easy_getinfo(easy, CURLINFO_NUM_CONNECTS, &response->new_connections);
    response->connection_reused = response->new_connections == 0;
    long http_version = 0;
    if (curl_easy_getinfo(easy, CURLINFO_HTTP_VERSION, &http_version) == CURLE_OK) {
        snprintf(response->http_protocol, sizeof(response->http_protocol), "%s",
                 http_protocol_name(http_version));
    }
    if (response->content_length < 0) {
        curl_off_t content_length = -1;
        if (curl_easy_getinfo(easy, CURLINFO_CONTENT_LENGTH_DOWNLOAD_T,
                             &content_length) == CURLE_OK &&
            content_length >= 0) {
            response->content_length = (int64_t)content_length;
        }
    }
    response->body_bytes = write_state.received;

    curl_slist_free_all(headers);
    free(url);
    /* Do not send more probes or start another direction after a 429.
     * The error page can itself violate a zero-byte probe's size limit. */
    if (response->status == 429) {
        atomic_store(session->options->rate_limited, true);
        snprintf(session->error, sizeof(session->error), "%s", CF_RATE_LIMIT);
        return CF_ERROR;
    }
    if (curl_status != CURLE_OK || write_state.overflow) {
        if (!session->error[0]) {
            snprintf(session->error, sizeof(session->error), "%s",
                     write_state.overflow ? "response violated body-size contract"
                                          : curl_easy_strerror(curl_status));
        }
        return CF_ERROR;
    }
    if (upload_source.read != upload_bytes) {
        snprintf(session->error, sizeof(session->error),
                 "upload source produced %" PRIu64 " of %" PRIu64 " bytes",
                 upload_source.read, upload_bytes);
        return CF_PROTOCOL_ERROR;
    }
    return CF_OK;
}

#ifdef NS_HAVE_LIBDATACHANNEL
/* Arbitrary absolute-URL GET used only by TURN credential discovery. */
static int http_get_buffer(const cf_options *options, const char *url,
                           buffer *body, long *status, char **headers_output)
{
    CURL *easy = curl_easy_init();
    if (!easy) {
        return -1;
    }
    struct curl_slist *headers = measurement_headers(options, false);
    if (!headers) {
        curl_easy_cleanup(easy);
        return -1;
    }
    buffer header_buffer = {0};
    curl_easy_setopt(easy, CURLOPT_URL, url);
    curl_easy_setopt(easy, CURLOPT_HTTPHEADER, headers);
    curl_easy_setopt(easy, CURLOPT_FOLLOWLOCATION, 0L);
    curl_easy_setopt(easy, CURLOPT_NOSIGNAL, 1L);
    curl_easy_setopt(easy, CURLOPT_TIMEOUT_MS, remaining_timeout_ms(options));
    curl_easy_setopt(easy, CURLOPT_ACCEPT_ENCODING, "identity");
    curl_easy_setopt(easy, CURLOPT_HTTP_CONTENT_DECODING, 0L);
    configure_tls(easy, options);
    curl_easy_setopt(easy, CURLOPT_WRITEFUNCTION, write_buf);
    curl_easy_setopt(easy, CURLOPT_WRITEDATA, body);
    if (headers_output) {
        curl_easy_setopt(easy, CURLOPT_HEADERFUNCTION, write_buf);
        curl_easy_setopt(easy, CURLOPT_HEADERDATA, &header_buffer);
    }
    CURLcode result = curl_easy_perform(easy);
    curl_easy_getinfo(easy, CURLINFO_RESPONSE_CODE, status);
    curl_slist_free_all(headers);
    curl_easy_cleanup(easy);
    if (headers_output) {
        *headers_output = header_buffer.data;
    } else {
        free(header_buffer.data);
    }
    return result == CURLE_OK ? 0 : -1;
}
#endif

static int parse_size_value(const char *text, size_t *value)
{
    if (!text || !*text || *text == '-') {
        return -1;
    }
    errno = 0;
    char *end = NULL;
    unsigned long long parsed = strtoull(text, &end, 10);
    if (errno != 0 || !end || *end != '\0' || parsed > INT_MAX) {
        return -1;
    }
    *value = (size_t)parsed;
    return 0;
}

static long parse_cf_timeout(const char *text)
{
    if (!text || !*text) return -1;
    errno = 0;
    char *end = NULL;
    double value = strtod(text, &end);
    if (errno || end == text || !isfinite(value) || value <= 0) return -1;
    double multiplier = 1000;
    if (*end == '\0' || strcmp(end, "s") == 0) multiplier = 1000;
    else if (strcmp(end, "ms") == 0) multiplier = 1;
    else if (strcmp(end, "m") == 0) multiplier = 60000;
    else if (strcmp(end, "h") == 0) multiplier = 3600000;
    else return -1;
    double milliseconds = value * multiplier;
    if (milliseconds < 1 || milliseconds > 86400000) return -1;
    return (long)milliseconds;
}

static int parse_provider(cf_options *options, int *argc, char ***argv)
{
    char **arguments = *argv;
    int output = 1;
    bool server_explicit = false;
    bool positional_server = false;

    options->provider = "auto";
    options->server = "http://localhost:8080";
    options->download_payload = "auto";
    options->download_framing = "auto";
    options->download_flush = "auto";
    options->timeout_ms = 60000;

    for (int index = 1; index < *argc; index++) {
        char *argument = arguments[index];
        bool keep = true;
        const char *value = NULL;

        if (strncmp(argument, "--provider=", 11) == 0) {
            value = argument + 11;
            options->provider_explicit = true;
            keep = false;
        } else if (strcmp(argument, "--provider") == 0) {
            if (++index >= *argc) return -1;
            value = arguments[index];
            options->provider_explicit = true;
            keep = false;
        }
        if (value) {
            if (!*value) return -1;
            options->provider = value;
            continue;
        }

#define KEEP_VALUE_OPTION(long_name, destination)                                      \
        if (strncmp(argument, long_name "=", sizeof(long_name)) == 0) {                \
            destination = argument + sizeof(long_name);                                \
        } else if (strcmp(argument, long_name) == 0) {                                 \
            if (index + 1 >= *argc) return -1;                                         \
            destination = arguments[index + 1];                                       \
            arguments[output++] = arguments[index++];                                 \
            arguments[output++] = arguments[index];                                   \
            continue;                                                                  \
        } else

        KEEP_VALUE_OPTION("--download-payload", options->download_payload) {
        KEEP_VALUE_OPTION("--download-framing", options->download_framing) {
        KEEP_VALUE_OPTION("--download-flush", options->download_flush) {
        if (strncmp(argument, "--download-chunk-bytes=", 23) == 0) {
            if (parse_size_value(argument + 23,
                                 &options->download_chunk_bytes) != 0) {
                return -1;
            }
        } else if (strcmp(argument, "--download-chunk-bytes") == 0) {
            if (index + 1 >= *argc ||
                parse_size_value(arguments[index + 1],
                                 &options->download_chunk_bytes) != 0) {
                return -1;
            }
            arguments[output++] = arguments[index++];
            arguments[output++] = arguments[index];
            continue;
        } else if (strncmp(argument, "--server=", 9) == 0) {
            options->server = argument + 9;
            server_explicit = true;
        } else if (strcmp(argument, "--server") == 0 ||
                   strcmp(argument, "-s") == 0) {
            if (index + 1 >= *argc) return -1;
            options->server = arguments[index + 1];
            server_explicit = true;
            arguments[output++] = arguments[index++];
            arguments[output++] = arguments[index];
            continue;
        } else if (strncmp(argument, "--token=", 8) == 0) {
            options->token = argument + 8;
        } else if (strcmp(argument, "--token") == 0) {
            if (index + 1 >= *argc) return -1;
            options->token = arguments[index + 1];
            arguments[output++] = arguments[index++];
            arguments[output++] = arguments[index];
            continue;
        } else if (strcmp(argument, "--json") == 0 ||
                   strcmp(argument, "-j") == 0) {
            options->json = true;
        } else if (strcmp(argument, "--verbose") == 0 || strcmp(argument, "-v") == 0) {
            options->verbose = true;
        } else if (strcmp(argument, "--no-spinner") == 0) {
            options->no_spinner = true;
        } else if (strcmp(argument, "--quiet") == 0) {
            options->quiet = true;
        } else if (strcmp(argument, "--csv") == 0 ||
                   strcmp(argument, "-c") == 0) {
            options->csv = true;
        } else if (strcmp(argument, "--quick") == 0 ||
                   strcmp(argument, "-q") == 0) {
            options->quick = true;
        } else if (strcmp(argument, "--download-only") == 0 ||
                   strcmp(argument, "-d") == 0) {
            options->download_only = true;
        } else if (strcmp(argument, "--upload-only") == 0 ||
                   strcmp(argument, "-u") == 0) {
            options->upload_only = true;
        } else if (strncmp(argument, "--timeout=", 10) == 0) {
            options->timeout_ms = parse_cf_timeout(argument + 10);
            if (options->timeout_ms <= 0) return -1;
        } else if (strcmp(argument, "--timeout") == 0 ||
                   strcmp(argument, "-t") == 0) {
            if (index + 1 >= *argc) return -1;
            options->timeout_ms = parse_cf_timeout(arguments[index + 1]);
            if (options->timeout_ms <= 0) return -1;
            arguments[output++] = arguments[index++];
            arguments[output++] = arguments[index];
            continue;
        } else if (strcmp(argument, "--no-packet-loss") == 0 ||
                   strcmp(argument, "--skip-packet-loss") == 0) {
            options->skip_packet = true;
            if (strcmp(argument, "--skip-packet-loss") == 0) {
                argument = "--no-packet-loss";
            }
        } else if (strcmp(argument, "--insecure") == 0 ||
                   strcmp(argument, "-k") == 0) {
            options->insecure = true;
            keep = false;
        } else if (strncmp(argument, "--turn-credentials-url=", 23) == 0) {
            options->turn_credentials_url = argument + 23;
            keep = false;
        } else if (strcmp(argument, "--turn-credentials-url") == 0) {
            if (++index >= *argc) return -1;
            options->turn_credentials_url = arguments[index];
            keep = false;
        } else if (strncmp(argument, "--turn-url=", 11) == 0) {
            options->turn_url = argument + 11;
            keep = false;
        } else if (strcmp(argument, "--turn-url") == 0) {
            if (++index >= *argc) return -1;
            options->turn_url = arguments[index];
            keep = false;
        } else if (strncmp(argument, "--turn-username=", 16) == 0) {
            options->turn_username = argument + 16;
            keep = false;
        } else if (strcmp(argument, "--turn-username") == 0) {
            if (++index >= *argc) return -1;
            options->turn_username = arguments[index];
            keep = false;
        } else if (strncmp(argument, "--turn-credential=", 18) == 0) {
            options->turn_credential = argument + 18;
            keep = false;
        } else if (strcmp(argument, "--turn-credential") == 0 ||
                   strcmp(argument, "--turn-password") == 0) {
            if (++index >= *argc) return -1;
            options->turn_credential = arguments[index];
            keep = false;
        } else if (argument[0] != '-') {
            if (server_explicit || positional_server) return -1;
            options->server = argument;
            positional_server = true;
        }

        if (keep) {
            arguments[output++] = argument;
        }
        }
        }
        }
#undef KEEP_VALUE_OPTION
    }

    arguments[output] = NULL;
    *argc = output;

    if (!options->provider_explicit) {
        const char *provider = getenv("NETSPEED_PROVIDER");
        if (provider && *provider) options->provider = provider;
    }
    if (!options->token) options->token = getenv("NETSPEED_TOKEN");
    if (!options->turn_credentials_url) {
        options->turn_credentials_url = getenv("NETSPEED_TURN_CREDENTIALS_URL");
    }
    if (!options->turn_url) options->turn_url = getenv("NETSPEED_TURN_URL");
    if (!options->turn_username) {
        options->turn_username = getenv("NETSPEED_TURN_USERNAME");
    }
    if (!options->turn_credential) {
        options->turn_credential = getenv("NETSPEED_TURN_CREDENTIAL");
    }

    if (strcasecmp(options->download_payload, "auto") != 0 &&
        strcasecmp(options->download_payload, "random") != 0 &&
        strcasecmp(options->download_payload, "zero") != 0) {
        return -1;
    }
    if (strcasecmp(options->download_framing, "auto") != 0 &&
        strcasecmp(options->download_framing, "fixed") != 0 &&
        strcasecmp(options->download_framing, "chunked") != 0) {
        return -1;
    }
    if (strcasecmp(options->download_flush, "auto") != 0 &&
        strcasecmp(options->download_flush, "true") != 0 &&
        strcasecmp(options->download_flush, "false") != 0) {
        return -1;
    }
    if (options->download_only && options->upload_only) {
        return -1;
    }
    if ((options->json ? 1 : 0) + (options->csv ? 1 : 0) +
            (options->quiet ? 1 : 0) >
        1) {
        return -1;
    }
    if (!options->server ||
        (strncmp(options->server, "http://", 7) != 0 &&
         strncmp(options->server, "https://", 8) != 0)) {
        return -1;
    }
    return 0;
}

static int probe_provider(cf_http_session *session, bool *netspeed,
                          bool *incompatible, bool *cloudflare)
{
    *netspeed = false;
    *incompatible = false;
    *cloudflare = false;

    const cf_options *options = session->options;
    buffer body = {0};
    cf_response response;
    int status = cf_http_request(session, "GET", "/meta", NULL, 0, -1,
                                 &body, CF_MAX_RESPONSE_BODY, NULL, &response);
    if (status == CF_OK && has_netspeed_marker(body.data)) {
        *netspeed = strstr(body.data, "\"measurementProtocolVersion\":2") != NULL ||
                    strstr(body.data, "\"measurementApiVersion\":2") != NULL;
        *incompatible = !*netspeed;
        free(body.data);
        return 0;
    }
    free(body.data);
    memset(&body, 0, sizeof(body));

    status = cf_http_request(session, "GET", "/__down",
                             "?bytes=0&compat=1", 0, 0, &body, 1, NULL,
                             &response);
    if (status == CF_OK) {
        *cloudflare = cloudflare_host(options->server, false) ||
                      response.cloudflare_fingerprint;
    }
    free(body.data);
    return status == CF_OK ? 0 : -1;
}

static int classify_payload(distributed_capture *capture, char *classification,
                            size_t classification_capacity, char *evidence,
                            size_t evidence_capacity)
{
    if (!capture || !capture_complete(capture)) {
        snprintf(evidence, evidence_capacity, "%s", "incomplete capture");
        return CF_PROTOCOL_ERROR;
    }
    size_t length = capture_compact(capture);
    if (!length) {
        snprintf(classification, classification_capacity, "%s", "empty");
        snprintf(evidence, evidence_capacity, "%s", "zero-length-body");
        return CF_OK;
    }
    bool all_zero = true;
    bool all_ascii_zero = true;
    uint64_t counts[256] = {0};
    for (size_t index = 0; index < length; index++) {
        unsigned char value = capture->data[index];
        counts[value]++;
        if (value != 0) all_zero = false;
        if (value != '0') all_ascii_zero = false;
    }
    if (all_zero) {
        snprintf(classification, classification_capacity, "%s", "zero");
        snprintf(evidence, evidence_capacity, "%s", "body-all-0x00");
        return CF_OK;
    }
    if (all_ascii_zero) {
        snprintf(classification, classification_capacity, "%s", "ascii-zero");
        snprintf(evidence, evidence_capacity, "%s", "body-all-0x30");
        return CF_OK;
    }

    double entropy = 0;
    for (size_t index = 0; index < 256; index++) {
        if (!counts[index]) continue;
        double probability = (double)counts[index] / (double)length;
        entropy -= probability * log2(probability);
    }
    uLongf compressed_capacity = compressBound((uLong)length);
    unsigned char *compressed = malloc((size_t)compressed_capacity);
    double ratio = 0;
    if (compressed &&
        compress2(compressed, &compressed_capacity, capture->data,
                  (uLong)length, Z_BEST_SPEED) == Z_OK) {
        ratio = (double)compressed_capacity / (double)length;
    }
    free(compressed);
    snprintf(evidence, evidence_capacity,
             "body-entropy=%.3f-bits-per-byte,zlib-ratio=%.3f", entropy,
             ratio);
    snprintf(classification, classification_capacity, "%s",
             length >= 4096 && entropy >= 7.5 && ratio >= 0.95 ? "random"
                                                               : "opaque");
    return CF_OK;
}

static int inspect_payload(cf_response *response, distributed_capture *capture,
                           char *classification, size_t classification_capacity,
                           char *evidence, size_t evidence_capacity,
                           char *error, size_t error_capacity)
{
    int status = classify_payload(capture, classification,
                                  classification_capacity, evidence,
                                  evidence_capacity);
    if (status != CF_OK) {
        snprintf(error, error_capacity, "%s", "download payload capture was incomplete");
        return status;
    }
    if (!response->payload[0]) {
        return CF_OK;
    }
    if (strcasecmp(response->payload, "random") != 0 &&
        strcasecmp(response->payload, "zero") != 0) {
        snprintf(error, error_capacity,
                 "unsupported X-Netspeed-Payload %s", response->payload);
        return CF_PROTOCOL_ERROR;
    }
    if (strcasecmp(response->payload, classification) != 0) {
        snprintf(error, error_capacity,
                 "download claimed payload %s but body classified as %s",
                 response->payload, classification);
        return CF_PROTOCOL_ERROR;
    }
    char body_evidence[192];
    snprintf(body_evidence, sizeof(body_evidence), "%s", evidence);
    snprintf(evidence, evidence_capacity, "X-Netspeed-Payload=%.31s; %.120s",
             response->payload, body_evidence);
    return CF_OK;
}

static int inspect_framing(const cf_response *response, uint64_t expected_bytes,
                           char *framing, size_t framing_capacity,
                           char *evidence, size_t evidence_capacity,
                           char *error, size_t error_capacity)
{
    bool chunked = header_has_directive(response->transfer_encoding, "chunked");
    if (response->framing[0]) {
        if (strcasecmp(response->framing, "fixed") == 0) {
            if (response->content_length != (int64_t)expected_bytes) {
                snprintf(error, error_capacity,
                         "download claimed fixed framing but Content-Length is %" PRId64,
                         response->content_length);
                return CF_PROTOCOL_ERROR;
            }
        } else if (strcasecmp(response->framing, "chunked") == 0) {
            if (response->content_length >= 0 ||
                (strncasecmp(response->http_protocol, "HTTP/1", 6) == 0 &&
                 !chunked)) {
                snprintf(error, error_capacity,
                         "%s", "download claimed chunked framing without HTTP chunked evidence");
                return CF_PROTOCOL_ERROR;
            }
        } else {
            snprintf(error, error_capacity,
                     "unsupported X-Netspeed-Framing %s", response->framing);
            return CF_PROTOCOL_ERROR;
        }
        snprintf(framing, framing_capacity, "%.15s", response->framing);
        snprintf(evidence, evidence_capacity,
                 "X-Netspeed-Framing=%s; protocol=%s", response->framing,
                 response->http_protocol);
        return CF_OK;
    }
    if (response->content_length >= 0) {
        if (response->content_length != (int64_t)expected_bytes) {
            snprintf(error, error_capacity,
                     "download Content-Length is %" PRId64 "; expected %" PRIu64,
                     response->content_length, expected_bytes);
            return CF_PROTOCOL_ERROR;
        }
        snprintf(framing, framing_capacity, "%s", "fixed");
        snprintf(evidence, evidence_capacity,
                 "Content-Length=%" PRId64 "; protocol=%s",
                 response->content_length, response->http_protocol);
        return CF_OK;
    }
    if (strncasecmp(response->http_protocol, "HTTP/1", 6) == 0 && chunked) {
        snprintf(framing, framing_capacity, "%s", "chunked");
        snprintf(evidence, evidence_capacity,
                 "Transfer-Encoding=chunked; protocol=%s",
                 response->http_protocol);
        return CF_OK;
    }
    snprintf(framing, framing_capacity, "%s", "streamed");
    snprintf(evidence, evidence_capacity, "no-Content-Length; protocol=%s",
             response->http_protocol);
    return CF_OK;
}

static bool content_encoding_is_identity(const char *value)
{
    if (!value || !*value) {
        return true;
    }
    const char *cursor = value;
    bool saw_token = false;
    while (*cursor) {
        while (*cursor == ',' || isspace((unsigned char)*cursor)) {
            cursor++;
        }
        const char *start = cursor;
        while (*cursor && *cursor != ',') {
            cursor++;
        }
        const char *end = cursor;
        while (end > start && isspace((unsigned char)end[-1])) {
            end--;
        }
        if (end == start || (size_t)(end - start) != strlen("identity") ||
            strncasecmp(start, "identity", strlen("identity")) != 0) {
            return false;
        }
        saw_token = true;
    }
    return saw_token;
}

static int verify_identity(const cf_response *response, char *error,
                           size_t error_capacity)
{
    if (!content_encoding_is_identity(response->content_encoding)) {
        snprintf(error, error_capacity,
                 "measurement response used unsupported Content-Encoding %s",
                 response->content_encoding);
        return CF_PROTOCOL_ERROR;
    }
    return CF_OK;
}

static int probe_transport(cf_http_session *session, cf_transport *transport,
                           char *error, size_t error_capacity)
{
    const cf_options *options = session->options;
    memset(transport, 0, sizeof(*transport));
    snprintf(transport->capability_source,
             sizeof(transport->capability_source), "%s", "behavioral-probe");
    transport->provider_defaults_only = true;
    transport->private_transport_discriminators_sent = false;
    snprintf(transport->download_path, sizeof(transport->download_path), "%s",
             "/__down");
    snprintf(transport->upload_path, sizeof(transport->upload_path), "%s",
             "/__up");
    snprintf(transport->latency_path, sizeof(transport->latency_path), "%s",
             "/__down");
    snprintf(transport->bytes_parameter, sizeof(transport->bytes_parameter), "%s",
             "bytes");
    snprintf(transport->upload_payload, sizeof(transport->upload_payload), "%s",
             "ascii-zero");
    snprintf(transport->requested_payload,
             sizeof(transport->requested_payload), "%s",
             options->download_payload);
    snprintf(transport->requested_framing,
             sizeof(transport->requested_framing), "%s",
             options->download_framing);
    transport->requested_chunk_bytes = options->download_chunk_bytes;
    snprintf(transport->requested_flush,
             sizeof(transport->requested_flush), "%s",
             options->download_flush);
    transport->transport_compression_disabled = true;
    snprintf(transport->request_accept_encoding,
             sizeof(transport->request_accept_encoding), "%s", "identity");
    snprintf(transport->request_cache_control,
             sizeof(transport->request_cache_control), "%s",
             "no-store, no-transform");
    snprintf(transport->request_pragma, sizeof(transport->request_pragma), "%s",
             "no-cache");
    snprintf(transport->upload_content_encoding,
             sizeof(transport->upload_content_encoding), "%s", "identity");

    char query[96];
    snprintf(query, sizeof(query), "?bytes=%u&id=%" PRId64,
             CF_TRANSPORT_PROBE_BYTES, (int64_t)(mono() * 1000000000.0));
    distributed_capture capture;
    capture_init(&capture, CF_TRANSPORT_PROBE_BYTES);
    cf_response response;
    int status = cf_http_request(session, "GET", transport->download_path,
                                 query, 0, CF_TRANSPORT_PROBE_BYTES, NULL, 0,
                                 &capture, &response);
    if (status != CF_OK) {
        snprintf(error, error_capacity, "Cloudflare transport probe failed: %s",
                 session->error[0] ? session->error : "network error");
        return status;
    }
    if (response.status / 100 != 2) {
        snprintf(error, error_capacity,
                 "Cloudflare transport probe returned HTTP %ld", response.status);
        return CF_PROTOCOL_ERROR;
    }
    if (response.body_bytes != CF_TRANSPORT_PROBE_BYTES) {
        snprintf(error, error_capacity,
                 "Cloudflare transport probe returned %" PRIu64 " of %u bytes",
                 response.body_bytes, CF_TRANSPORT_PROBE_BYTES);
        return CF_PROTOCOL_ERROR;
    }
    status = verify_identity(&response, error, error_capacity);
    if (status != CF_OK) return status;
    status = inspect_payload(&response, &capture, transport->selected_payload,
                             sizeof(transport->selected_payload),
                             transport->payload_evidence,
                             sizeof(transport->payload_evidence), error,
                             error_capacity);
    if (status != CF_OK) return status;
    status = inspect_framing(&response, CF_TRANSPORT_PROBE_BYTES,
                             transport->selected_framing,
                             sizeof(transport->selected_framing),
                             transport->framing_evidence,
                             sizeof(transport->framing_evidence), error,
                             error_capacity);
    if (status != CF_OK) return status;

    if (response.invalid_chunk_bytes_header) {
        snprintf(error, error_capacity, "%s",
                 "invalid X-Netspeed-Chunk-Bytes value");
        return CF_PROTOCOL_ERROR;
    }
    if (response.chunk_bytes_header_present) {
        transport->chunk_bytes_present = true;
        transport->chunk_bytes = (size_t)response.chunk_bytes;
        snprintf(transport->chunk_evidence, sizeof(transport->chunk_evidence),
                 "X-Netspeed-Chunk-Bytes=%" PRId64, response.chunk_bytes);
    }
    if (response.invalid_flush_header) {
        snprintf(error, error_capacity, "%s", "invalid X-Netspeed-Flush value");
        return CF_PROTOCOL_ERROR;
    }
    if (response.flush_present) {
        transport->flush_present = true;
        transport->flush = response.flush;
        snprintf(transport->flush_evidence, sizeof(transport->flush_evidence),
                 "X-Netspeed-Flush=%s", response.flush ? "true" : "false");
    }

    snprintf(transport->response_content_encoding,
             sizeof(transport->response_content_encoding), "%s",
             response.content_encoding[0] ? response.content_encoding : "identity");
    transport->response_no_store =
        header_has_directive(response.cache_control, "no-store");
    transport->response_no_transform =
        header_has_directive(response.cache_control, "no-transform");
    transport->proxy_buffer_suppression_observed =
        strcasecmp(response.x_accel_buffering, "no") == 0;

    if (strcasecmp(options->download_payload, "auto") != 0 &&
        strcasecmp(options->download_payload,
                   transport->selected_payload) != 0) {
        snprintf(error, error_capacity,
                 "Cloudflare endpoint provider-default payload is %s (%s); --download-payload=%s cannot be honored without sending a Netspeed-specific query parameter",
                 transport->selected_payload, transport->payload_evidence,
                 options->download_payload);
        return CF_CONTROL_ERROR;
    }
    if (strcasecmp(options->download_framing, "auto") != 0 &&
        strcasecmp(options->download_framing,
                   transport->selected_framing) != 0) {
        snprintf(error, error_capacity,
                 "Cloudflare endpoint provider-default framing is %s (%s); --download-framing=%s cannot be honored without sending a Netspeed-specific query parameter",
                 transport->selected_framing, transport->framing_evidence,
                 options->download_framing);
        return CF_CONTROL_ERROR;
    }
    if (options->download_chunk_bytes > 0) {
        if (!transport->chunk_bytes_present) {
            snprintf(error, error_capacity,
                     "cannot verify --download-chunk-bytes=%zu: endpoint supplied no exact X-Netspeed-Chunk-Bytes evidence",
                     options->download_chunk_bytes);
            return CF_CONTROL_ERROR;
        }
        if (transport->chunk_bytes != options->download_chunk_bytes) {
            snprintf(error, error_capacity,
                     "Cloudflare endpoint provider-default chunk size is %zu, not requested %zu",
                     transport->chunk_bytes, options->download_chunk_bytes);
            return CF_CONTROL_ERROR;
        }
    }
    if (strcasecmp(options->download_flush, "auto") != 0) {
        if (!transport->flush_present) {
            snprintf(error, error_capacity,
                     "cannot verify --download-flush=%s: endpoint supplied no X-Netspeed-Flush evidence",
                     options->download_flush);
            return CF_CONTROL_ERROR;
        }
        bool requested = strcasecmp(options->download_flush, "true") == 0;
        if (requested != transport->flush) {
            snprintf(error, error_capacity,
                     "Cloudflare endpoint provider-default flush is %s, not requested %s",
                     transport->flush ? "true" : "false",
                     requested ? "true" : "false");
            return CF_CONTROL_ERROR;
        }
    }
    return CF_OK;
}

static int verify_anti_transform_drift(const cf_response *response,
                                       const cf_transport *transport,
                                       char *error, size_t error_capacity)
{
    if (transport->response_no_store &&
        !header_has_directive(response->cache_control, "no-store")) {
        snprintf(error, error_capacity, "%s",
                 "measurement response lost probed Cache-Control no-store");
        return CF_PROTOCOL_ERROR;
    }
    if (transport->response_no_transform &&
        !header_has_directive(response->cache_control, "no-transform")) {
        snprintf(error, error_capacity, "%s",
                 "measurement response lost probed Cache-Control no-transform");
        return CF_PROTOCOL_ERROR;
    }
    if (transport->proxy_buffer_suppression_observed &&
        strcasecmp(response->x_accel_buffering, "no") != 0) {
        snprintf(error, error_capacity, "%s",
                 "measurement response lost probed X-Accel-Buffering: no");
        return CF_PROTOCOL_ERROR;
    }
    return CF_OK;
}

static int verify_download(const cf_response *response,
                           distributed_capture *capture, uint64_t expected_bytes,
                           const cf_transport *transport, char *error,
                           size_t error_capacity)
{
    int status = verify_identity(response, error, error_capacity);
    if (status != CF_OK) return status;
    if (response->invalid_chunk_bytes_header) {
        snprintf(error, error_capacity, "%s",
                 "download returned invalid X-Netspeed-Chunk-Bytes");
        return CF_PROTOCOL_ERROR;
    }
    if (response->invalid_flush_header) {
        snprintf(error, error_capacity, "%s",
                 "download returned invalid X-Netspeed-Flush");
        return CF_PROTOCOL_ERROR;
    }
    if (response->status / 100 != 2) {
        snprintf(error, error_capacity, "download returned HTTP %ld",
                 response->status);
        return CF_PROTOCOL_ERROR;
    }
    if (response->body_bytes != expected_bytes) {
        snprintf(error, error_capacity,
                 "download returned %" PRIu64 " of %" PRIu64 " bytes",
                 response->body_bytes, expected_bytes);
        return CF_PROTOCOL_ERROR;
    }
    status = verify_anti_transform_drift(response, transport, error,
                                         error_capacity);
    if (status != CF_OK) return status;
    char payload[16];
    char payload_evidence[192];
    status = inspect_payload((cf_response *)response, capture, payload,
                             sizeof(payload), payload_evidence,
                             sizeof(payload_evidence), error, error_capacity);
    if (status != CF_OK) return status;
    if (strcasecmp(payload, transport->selected_payload) != 0) {
        snprintf(error, error_capacity,
                 "download payload drifted from %s to %s",
                 transport->selected_payload, payload);
        return CF_PROTOCOL_ERROR;
    }
    char framing[16];
    char framing_evidence[192];
    status = inspect_framing(response, expected_bytes, framing,
                             sizeof(framing), framing_evidence,
                             sizeof(framing_evidence), error, error_capacity);
    if (status != CF_OK) return status;
    if (strcasecmp(framing, transport->selected_framing) != 0) {
        snprintf(error, error_capacity,
                 "download framing drifted from %s to %s",
                 transport->selected_framing, framing);
        return CF_PROTOCOL_ERROR;
    }
    if (transport->chunk_bytes_present &&
        response->chunk_bytes != (int64_t)transport->chunk_bytes) {
        snprintf(error, error_capacity,
                 "download chunk-size evidence drifted from %zu",
                 transport->chunk_bytes);
        return CF_PROTOCOL_ERROR;
    }
    if (transport->flush_present &&
        (!response->flush_present || response->flush != transport->flush)) {
        snprintf(error, error_capacity,
                 "download flush evidence drifted from %s",
                 transport->flush ? "true" : "false");
        return CF_PROTOCOL_ERROR;
    }
    return CF_OK;
}

static int verify_latency(const cf_response *response,
                          const cf_transport *transport, char *error,
                          size_t error_capacity)
{
    int status = verify_identity(response, error, error_capacity);
    if (status != CF_OK) return status;
    if (response->status / 100 != 2 || response->body_bytes != 0 ||
        (response->content_length >= 0 && response->content_length != 0)) {
        snprintf(error, error_capacity,
                 "zero-byte latency request returned HTTP %ld and %" PRIu64 " bytes",
                 response->status, response->body_bytes);
        return CF_PROTOCOL_ERROR;
    }
    return verify_anti_transform_drift(response, transport, error,
                                       error_capacity);
}

static int transfer_once_session(cf_http_session *session,
                                 const cf_transport *transport, bool upload,
                                 size_t bytes, double *mbps, double *planned_mbps,
                                 char *error, size_t error_capacity)
{
    char query[128];
    snprintf(query, sizeof(query), "?bytes=%zu&id=%" PRId64, bytes,
             (int64_t)(mono() * 1000000000.0));
    cf_response response;
    distributed_capture capture;
    distributed_capture *capture_pointer = NULL;
    if (!upload) {
        capture_init(&capture, bytes);
        capture_pointer = &capture;
    }
    int status = cf_http_request(session, upload ? "POST" : "GET",
                                 upload ? transport->upload_path
                                        : transport->download_path,
                                 query, upload ? bytes : 0,
                                 upload ? -1 : (int64_t)bytes, NULL,
                                 upload ? CF_MAX_RESPONSE_BODY : 0,
                                 capture_pointer, &response);
    if (status != CF_OK) {
        snprintf(error, error_capacity, "%s",
                 session->error[0] ? session->error : "HTTP request failed");
        return status;
    }
    if (upload) {
        status = verify_identity(&response, error, error_capacity);
        if (status != CF_OK) return status;
        if (response.status / 100 != 2) {
            snprintf(error, error_capacity, "upload returned HTTP %ld",
                     response.status);
            return CF_PROTOCOL_ERROR;
        }
        if (response.invalid_upload_bytes ||
            (response.upload_bytes_present && response.upload_bytes != (int64_t)bytes)) {
            snprintf(error, error_capacity,
                     "invalid or mismatched CF-Meta-Upload-Bytes (expected %zu)", bytes);
            return CF_PROTOCOL_ERROR;
        }
    } else {
        status = verify_download(&response, &capture, bytes, transport,
                                 error, error_capacity);
        if (status != CF_OK) return status;
    }
    if (response.total_ms <= 0) {
        snprintf(error, error_capacity, "%s", "transfer duration was not positive");
        return CF_PROTOCOL_ERROR;
    }
    /* Exclude DNS, TCP, TLS and proxy setup from calibration. */
    double elapsed = response.total_ms;
    if (planned_mbps) {
        if (elapsed > response.pretransfer_ms) elapsed -= response.pretransfer_ms;
        /* A small warmup can spend most of its time waiting for the first
         * byte. Using that wait as body time creates a flood of short requests.
         * For POST the first byte follows the body, so use idle RTT instead.
         * Bound the extrapolation for responses delivered in a single burst.
         * This estimate only selects request sizes, never a reported rate. */
        double overhead = upload ? session->load->idle_ms : response.request_to_first_byte_ms;
        double body_ms = fmax(elapsed / 4.0, elapsed - fmax(0, overhead));
        *planned_mbps = (double)bytes * 8.0 / body_ms / 1000.0;
    }
    *mbps = (double)bytes * 8.0 / elapsed / 1000.0;
    return CF_OK;
}

/* Each worker keeps its easy handle through warmup and the timed run.
 * All workers wait for the same start, including the latency warmup. */
static void *load_worker(void *opaque)
{
    cf_http_session *session = opaque;
    load_state *state = session->load;
    char message[256] = {0};
    double estimate = 0, planned = 0;
    session->window_until = 0;
    int status = transfer_once_session(session, state->transport, state->upload,
                                       state->warmup_bytes, &estimate, &planned,
                                       message, sizeof(message));
    pthread_mutex_lock(&state->mutex);
    if (status != CF_OK && !state->failed) {
        state->failed = true;
        snprintf(state->error, sizeof(state->error), "warmup transfer failed: %.220s", message);
    }
    state->warmup_mbps += estimate;
    state->planned_mbps += planned;
    state->ready++;
    pthread_cond_broadcast(&state->changed);
    while (!state->released)
        pthread_cond_wait(&state->changed, &state->mutex);
    bool run = !state->failed;
    session->window_until = state->until;
    pthread_mutex_unlock(&state->mutex);
    while (run && mono() < state->until) {
        double mbps = 0;
        char error[256] = {0};
        status = transfer_once_session(session, state->transport,
                                       state->upload, state->bytes,
                                       &mbps, NULL, error, sizeof(error));
        if (status != CF_OK) {
            pthread_mutex_lock(&state->mutex);
            state->failed = true;
            snprintf(state->error, sizeof(state->error), "%s", error);
            pthread_mutex_unlock(&state->mutex);
            break;
        }
        pthread_mutex_lock(&state->mutex);
        /* Count bytes observed inside the common window, accepting them only
         * after the full transfer has passed its response contract. */
        state->completed += session->window_bytes;
        if (state->options->progress) {
            double now = mono();
            if (now - state->last_progress >= 0.1) {
                state->last_progress = now;
                double elapsed = fmin(now, state->until) - state->started;
                ns_progress_update(state->upload ? "upload" : "download",
                                   (int)(elapsed * 1000), (int)round((state->until - state->started) * 1000),
                                   ns_live_mbps(NULL, 0, elapsed * 1000, state->completed));
            }
        }
        if (dpush(&state->samples, mbps) != 0) {
            state->failed = true;
            snprintf(state->error, sizeof(state->error), "%s",
                     "throughput sample allocation failed");
        }
        bool failed = state->failed;
        pthread_mutex_unlock(&state->mutex);
        if (failed) break;
    }
    pthread_mutex_lock(&state->mutex);
    state->finished++;
    pthread_cond_broadcast(&state->changed);
    pthread_mutex_unlock(&state->mutex);
    return NULL;
}

static double prioritized_server_duration_ms(const char *header)
{
    if (!header || !*header) return 0;
    double cf_speed_total = 0;
    double app = 0;
    char copy[1024];
    snprintf(copy, sizeof(copy), "%s", header);
    char *save_entry = NULL;
    for (char *entry = strtok_r(copy, ",", &save_entry); entry;
         entry = strtok_r(NULL, ",", &save_entry)) {
        char *save_part = NULL;
        char *name = strtok_r(entry, ";", &save_part);
        if (!name) continue;
        name = trim_header_value(name);
        double duration = 0;
        for (char *part = strtok_r(NULL, ";", &save_part); part;
             part = strtok_r(NULL, ";", &save_part)) {
            part = trim_header_value(part);
            if (strncasecmp(part, "dur=", 4) == 0) {
                char *value = part + 4;
                if (*value == '"') value++;
                errno = 0;
                char *end = NULL;
                double parsed = strtod(value, &end);
                if (errno == 0 && end != value && parsed > CF_SERVER_TIMING_MIN_MS) {
                    duration = parsed;
                }
            }
        }
        if (duration <= 0) continue;
        if (strcasecmp(name, "cfReqDur") == 0 ||
            strcasecmp(name, "cfRequestDur") == 0 ||
            strcasecmp(name, "cfReqDuration") == 0 ||
            strcasecmp(name, "cfRequestDuration") == 0) {
            return duration;
        }
        if (strncasecmp(name, "cfSpeed", 7) == 0) {
            cf_speed_total += duration;
        } else if (strcasecmp(name, "app") == 0) {
            app = duration;
        }
    }
    if (cf_speed_total > 0) return cf_speed_total;
    return app;
}

static void latency_add_protocol(cf_latency_session *session,
                                 const char *protocol)
{
    if (!protocol || !*protocol) return;
    for (int index = 0; index < session->protocol_count; index++) {
        if (strcmp(session->protocols[index], protocol) == 0) return;
    }
    if (session->protocol_count < CF_MAX_PROTOCOLS) {
        snprintf(session->protocols[session->protocol_count],
                 sizeof(session->protocols[session->protocol_count]), "%s",
                 protocol);
        session->protocol_count++;
    }
}

static int latency_attempt(cf_latency_session *session, const char *during,
                           int sequence, int attempt, double *milliseconds,
                           bool *reused, bool *adjusted, char *error,
                           size_t error_capacity)
{
    char query[192];
    snprintf(query, sizeof(query),
             "?bytes=0&during=%s&id=%" PRId64 "&seq=%d&attempt=%d",
             during, (int64_t)(mono() * 1000000000.0), sequence, attempt);
    cf_response response;
    int status = cf_http_request(session->http, "GET",
                                 session->transport->latency_path, query, 0, 0,
                                 NULL, 0, NULL, &response);
    if (status != CF_OK) {
        snprintf(error, error_capacity, "%s",
                 session->http->error[0] ? session->http->error
                                        : "latency request failed");
        return status;
    }
    status = verify_latency(&response, session->transport, error,
                            error_capacity);
    if (status != CF_OK) return status;
    if (response.request_to_first_byte_ms <= 0) {
        snprintf(error, error_capacity, "%s",
                 "latency request produced non-positive first-byte timing");
        return CF_PROTOCOL_ERROR;
    }
    *milliseconds = response.request_to_first_byte_ms;
    *adjusted = false;
    double server_duration =
        prioritized_server_duration_ms(response.server_timing);
    if (server_duration > 0 && server_duration < *milliseconds) {
        *milliseconds -= server_duration;
        *adjusted = true;
    }
    if (*milliseconds <= 0) {
        snprintf(error, error_capacity, "%s",
                 "latency was non-positive after Server-Timing adjustment");
        return CF_PROTOCOL_ERROR;
    }
    *reused = response.connection_reused;
    latency_add_protocol(session, response.http_protocol);
    return CF_OK;
}

static int latency_prime(cf_latency_session *session, const char *during,
                         char *error, size_t error_capacity)
{
    double milliseconds = 0;
    bool reused = false;
    bool adjusted = false;
    session->warmup_requests++;
    return latency_attempt(session, during, -1, 0, &milliseconds, &reused,
                           &adjusted, error, error_capacity);
}

static int latency_probe(cf_latency_session *session, const char *during,
                         int sequence, double until, double *milliseconds,
                         char *error, size_t error_capacity)
{
    for (int attempt = 0; attempt < CF_LATENCY_ATTEMPTS; attempt++) {
        if (until > 0 && mono() >= until) {
            snprintf(error, error_capacity, "load window ended before a warm latency probe");
            return CF_ERROR;
        }
        bool reused = false;
        bool adjusted = false;
        int status = latency_attempt(session, during, sequence, attempt,
                                     milliseconds, &reused, &adjusted, error,
                                     error_capacity);
        if (status != CF_OK) return status;
        if (!reused) {
            session->discarded_cold_attempts++;
            session->warmup_requests++;
            continue;
        }
        if (adjusted) session->server_timing_adjusted_samples++;
        return CF_OK;
    }
    snprintf(error, error_capacity,
             "Cloudflare latency connection was not reused after %d attempts",
             CF_LATENCY_ATTEMPTS);
    return CF_PROTOCOL_ERROR;
}

static latency_result latency_summary(const doubles *samples,
                                      const cf_latency_session *session,
                                      const char *failure)
{
    latency_result result = {0};
    result.samples = *samples;
    result.warm_samples = (int)samples->n;
    result.connection_reused = samples->n > 0;
    if (session) {
        result.warmup_requests = session->warmup_requests;
        result.discarded_cold_attempts = session->discarded_cold_attempts;
        result.server_timing_adjusted_samples =
            session->server_timing_adjusted_samples;
        result.protocol_count = session->protocol_count;
        for (int index = 0; index < session->protocol_count; index++) {
            snprintf(result.protocols[index], sizeof(result.protocols[index]),
                     "%s", session->protocols[index]);
        }
    }
    if (samples->n < 3) {
        snprintf(result.error, sizeof(result.error), "%s",
                 failure && *failure ? failure
                                     : "insufficient warm latency probes");
        return result;
    }
    result.available = true;
    result.median = percentile(samples, 0.5);
    result.p90 = percentile(samples, 0.9);
    result.jitter = result.p90 - result.median;
    return result;
}

static latency_result idle_latency(cf_http_session *http,
                                   const cf_transport *transport)
{
    doubles samples = {0};
    const cf_options *options = http->options;
    cf_latency_session session = {.transport = transport, .http = http};
    char error[256] = {0};
    int status = latency_prime(&session, "idle", error, sizeof(error));
    int count = options->quick ? 5 : 10;
    for (int index = 0; status == CF_OK && index < count; index++) {
        double value = 0;
        status = latency_probe(&session, "idle", index, 0, &value, error,
                               sizeof(error));
        if (status == CF_OK && dpush(&samples, value) != 0) {
            status = CF_ERROR;
            snprintf(error, sizeof(error), "%s",
                     "latency sample allocation failed");
        }
        if (options->progress && status == CF_OK)
            ns_progress_update("idle latency", index + 1, count, value);
    }
    latency_result result = latency_summary(&samples, &session,
                                            status == CF_OK ? NULL : error);
    return result;
}

static speed_result direction(cf_http_session *http, cf_http_session *pool,
                              const cf_transport *transport, bool upload,
                              double idle_ms, latency_result *loaded_latency)
{
    const cf_options *options = http->options;
    speed_result result = {0};
    if (atomic_load(options->rate_limited)) {
        snprintf(result.error, sizeof(result.error), "skipped after %s", CF_RATE_LIMIT);
        snprintf(loaded_latency->error, sizeof(loaded_latency->error), "%s", result.error);
        return result;
    }
    int workers = options->quick ? 2 : CF_MAX_WORKERS;
    double seconds = options->quick ? 0.9 : 1.8;
    size_t warmup_bytes = upload ? 512U * 1024U : 1024U * 1024U;
    const char *condition = upload ? "upload" : "download";
    cf_latency_session latency = {.transport = transport, .http = http};
    doubles latency_values = {0};
    char error[256] = {0};
    load_state state = {
        .options = options,
        .transport = transport,
        .upload = upload,
        .warmup_bytes = warmup_bytes / (size_t)workers,
        .idle_ms = idle_ms,
        .mutex = PTHREAD_MUTEX_INITIALIZER,
        .changed = PTHREAD_COND_INITIALIZER,
    };
    pthread_t threads[CF_MAX_WORKERS];
    int created = 0;
    for (; created < workers; ++created) {
        cf_http_session *session = &pool[created];
        if (!session->easy) cf_http_session_init(session, options);
        session->load = &state;
        if (!session->easy || pthread_create(&threads[created], NULL, load_worker, session))
            break;
    }

    int latency_status = latency_prime(&latency, condition, error, sizeof(error));
    pthread_mutex_lock(&state.mutex);
    while (state.ready < created)
        pthread_cond_wait(&state.changed, &state.mutex);
    if (created != workers) {
        state.failed = true;
        snprintf(state.error, sizeof(state.error), "failed to start throughput worker");
    }
    if (options->text_mode && !state.failed) {
        ns_progress_pause();
        printf(FIELD "%.2f Mbps  bytes=%zu\n", upload ? "Upload warmup" : "Download warmup",
               state.warmup_mbps, warmup_bytes);
        ns_progress_resume(condition);
    }

    double target = state.planned_mbps * 1000000.0 * seconds / 8.0 / workers;
    state.bytes = (size_t)fmax(256U * 1024U, fmin(32U * 1024U * 1024U, target));
    state.started = state.last_progress = mono();
    state.until = state.started + seconds;
    state.released = true;
    pthread_cond_broadcast(&state.changed);
    /* A thread that is connecting or waiting for its first byte is not
     * evidence of load. Never score latency on an empty transfer window. */
    while (!state.has_bytes && state.finished < created && !state.failed)
        pthread_cond_wait(&state.changed, &state.mutex);
    bool measuring = state.has_bytes && !state.failed;
    pthread_mutex_unlock(&state.mutex);

    int probes = options->quick ? 4 : 8;
    for (int index = 0; measuring && latency_status == CF_OK && index < probes &&
                        mono() < state.until;
         index++) {
        double value = 0;
        /* Cover the remaining window evenly. A slow response already
         * consumed its interval, so do not add a delay after every RTT. */
        double now = mono();
        double next = now + fmax(0.040, (state.until - now) / (probes - index));
        latency_status = latency_probe(&latency, condition, index, state.until,
                                       &value, error, sizeof(error));
        if (latency_status == CF_OK && dpush(&latency_values, value) != 0) {
            latency_status = CF_ERROR;
            snprintf(error, sizeof(error), "%s",
                     "loaded-latency sample allocation failed");
        }
        if (options->progress && latency_status == CF_OK)
            ns_progress_update(upload ? "upload latency" : "download latency", index + 1, probes, value);
        double wait = next - mono();
        if (index + 1 == probes || next >= state.until) break;
        if (latency_status == CF_OK && wait > 0)
            sleep_us((long)(wait * 1000000.0));
    }
    for (int index = 0; index < created; index++)
        pthread_join(threads[index], NULL);
    for (int index = 0; index < workers; index++)
        pool[index].load = NULL;
    pthread_cond_destroy(&state.changed);
    pthread_mutex_destroy(&state.mutex);

    if (atomic_load(options->rate_limited)) {
        state.failed = true;
        snprintf(state.error, sizeof(state.error), "%s", CF_RATE_LIMIT);
    }
    if (state.failed || !state.completed) {
        free(latency_values.v);
        latency_values = (doubles){0};
        latency.server_timing_adjusted_samples = 0;
        latency_status = CF_ERROR;
        snprintf(error, sizeof(error), "no verified throughput during latency probes");
    }
    *loaded_latency = latency_summary(&latency_values, &latency,
                                     latency_status == CF_OK ? NULL : error);
    if (state.failed) {
        snprintf(result.error, sizeof(result.error),
                 "throughput window failed: %.220s", state.error);
        free(state.samples.v);
        return result;
    }
    if (!state.samples.n || !state.completed) {
        snprintf(result.error, sizeof(result.error), "%s",
                 "no verified bytes arrived inside the throughput window");
        free(state.samples.v);
        return result;
    }
    result.available = true;
    result.window_bytes = state.completed;
    result.window_seconds = seconds;
    result.workers = workers;
    result.request_bytes = state.bytes;
    result.mbps = (double)state.completed * 8.0 / seconds / 1000000.0;
    result.samples = state.samples;
    result.evidence = upload ? "client-observed-complete-body"
                             : "exact-response-byte-count";
    return result;
}
#ifdef NS_HAVE_LIBDATACHANNEL
typedef struct{pthread_mutex_t mu;pthread_cond_t cv;int sender_pc,receiver_pc,sender_dc,receiver_dc;bool sender_open,receiver_open,sender_gathered,receiver_gathered;bool got[1001];} loop_ctx;
static void RTC_API gather_cb(int pc,rtcGatheringState st,void*ptr){loop_ctx*c=ptr;if(st==RTC_GATHERING_COMPLETE){pthread_mutex_lock(&c->mu);if(pc==c->sender_pc)c->sender_gathered=true;if(pc==c->receiver_pc)c->receiver_gathered=true;pthread_cond_broadcast(&c->cv);pthread_mutex_unlock(&c->mu);}}
static void RTC_API open_cb(int id,void*ptr){loop_ctx*c=ptr;pthread_mutex_lock(&c->mu);if(id==c->sender_dc)c->sender_open=true;if(id==c->receiver_dc)c->receiver_open=true;pthread_cond_broadcast(&c->cv);pthread_mutex_unlock(&c->mu);}
static void RTC_API msg_cb(int id,const char*m,int size,void*ptr){(void)id;loop_ctx*c=ptr;char b[32];if(size<0)size=(int)strlen(m);if(size<=0||size>30)return;memcpy(b,m,(size_t)size);b[size]=0;char*e=NULL;long n=strtol(b,&e,10);if(!e||*e||n<1||n>1000)return;pthread_mutex_lock(&c->mu);c->got[n]=true;pthread_cond_broadcast(&c->cv);pthread_mutex_unlock(&c->mu);}
static void RTC_API dc_cb(int pc,int dc,void*ptr){(void)pc;loop_ctx*c=ptr;pthread_mutex_lock(&c->mu);c->receiver_dc=dc;pthread_mutex_unlock(&c->mu);rtcSetUserPointer(dc,c);rtcSetOpenCallback(dc,open_cb);rtcSetMessageCallback(dc,msg_cb);}
static char*get_sdp(int pc){int n=rtcGetLocalDescription(pc,NULL,0);if(n<=0)return NULL;char*s=malloc((size_t)n);if(!s)return NULL;if(rtcGetLocalDescription(pc,s,n)<0){free(s);return NULL;}return s;}
static int wait_gather(loop_ctx*c,int pc){double end=mono()+12;pthread_mutex_lock(&c->mu);while(mono()<end){bool done=(pc==c->sender_pc)?c->sender_gathered:c->receiver_gathered;if(done){pthread_mutex_unlock(&c->mu);return 0;}struct timespec ts;clock_gettime(CLOCK_REALTIME,&ts);ts.tv_nsec+=100000000;if(ts.tv_nsec>=1000000000){ts.tv_sec++;ts.tv_nsec-=1000000000;}pthread_cond_timedwait(&c->cv,&c->mu,&ts);}pthread_mutex_unlock(&c->mu);return-1;}
static char*pct_encode(const char*s){size_t n=strlen(s),cap=n*3+1;char*out=malloc(cap),*p=out;if(!out)return NULL;const char*hex="0123456789ABCDEF";for(size_t i=0;i<n;i++){unsigned char c=(unsigned char)s[i];if((c>='a'&&c<='z')||(c>='A'&&c<='Z')||(c>='0'&&c<='9')||strchr("-._~",c))*p++=(char)c;else{*p++='%';*p++=hex[c>>4];*p++=hex[c&15];}}*p=0;return out;}
static bool udp_relay(const char *url)
{
    if (!url || strncasecmp(url, "turn:", 5) != 0 || !url[5]) return false;
    const char *query = strchr(url, '?');
    return !query || !strcasecmp(query, "?transport=udp");
}

static const char *relay_url(json_value_t *urls)
{
    if (!urls) return NULL;
    if (urls->type == JSON_STRING && udp_relay(urls->u.string))
        return urls->u.string;
    if (urls->type == JSON_ARRAY) {
        for (json_element_t *e = urls->u.array; e; e = e->next) {
            if (e->value->type == JSON_STRING && udp_relay(e->value->u.string))
                return e->value->u.string;
        }
    }
    return NULL;
}

/* Select credentials and a UDP URL from the same ICE server. A Cloudflare
 * speedtest credential service may leave the server to the caller. */
static bool relay_settings(json_value_t *entry, const char *fallback,
                           const char **url, const char **user, const char **pass)
{
    *user = json_get_string(entry, "username");
    *pass = json_get_string(entry, "credential");
    if (!*user || !**user || !*pass || !**pass) return false;
    json_value_t *urls = json_get(entry, "urls");
    if (!urls) urls = json_get(entry, "servers");
    *url = relay_url(urls);
    if (!*url) *url = json_get_string(entry, "server");
    if (!*url && !urls) *url = fallback;
    return *url && **url;
}

static bool read_relay(json_value_t *root, const char *fallback,
                       const char **url, const char **user, const char **pass)
{
    json_value_t *ice = json_get(root, "iceServers");
    if (ice && ice->type == JSON_ARRAY) {
        for (json_element_t *e = ice->u.array; e; e = e->next) {
            if (relay_settings(e->value, NULL, url, user, pass)) return true;
        }
        return false;
    }
    return relay_settings(ice ? ice : root, fallback, url, user, pass);
}

static bool loopback_uri(const cf_options *options, char *uri, size_t size,
                         packet_result *result)
{
    const char *url = options->turn_url;
    const char *user = options->turn_username;
    const char *pass = options->turn_credential;
    json_value_t *root = NULL;
    if (!url || !*url || !user || !*user || !pass || !*pass) {
        const char *api = options->turn_credentials_url;
        char *owned = NULL;
        if (!api || !*api) {
            if (cloudflare_host(options->server, true)) {
                snprintf(result->reason, sizeof(result->reason),
                         "Cloudflare packet loss requires --turn-credentials-url or "
                         "--turn-url with TURN credentials");
                return false;
            }
            api = owned = join_url(options->server, "/api/turn/credentials", NULL);
        }
        buffer body = {0};
        long status = 0;
        if (api && http_get_buffer(options, api, &body, &status, NULL) == 0 &&
            status / 100 == 2 && body.data)
            root = json_parse(body.data);
        free(owned);
        free(body.data);
        if (!read_relay(root, options->turn_url, &url, &user, &pass)) {
            snprintf(result->reason, sizeof(result->reason),
                     "TURN credentials or UDP server unavailable");
            json_free(root);
            return false;
        }
    }

    if (!strncasecmp(url, "turn:", 5)) url += 5;
    const char *query = strchr(url, '?');
    bool valid = false;
    if (!*url || *url == '?' || strpbrk(url, "/@# \t\r\n") ||
        !strncasecmp(url, "turns:", 6) || !strncasecmp(url, "stun:", 5) ||
        (query && strcasecmp(query, "?transport=udp"))) {
        snprintf(result->reason, sizeof(result->reason), "TURN loopback requires a UDP relay");
    } else {
        char *eu = pct_encode(user), *ep = pct_encode(pass);
        int len = eu && ep ? snprintf(uri, size, "turn:%s:%s@%s%s", eu, ep, url,
                                      query ? "" : "?transport=udp") : -1;
        valid = len > 0 && (size_t)len < size;
        if (!valid)
            snprintf(result->reason, sizeof(result->reason), "cannot encode TURN credentials");
        free(eu);
        free(ep);
    }
    json_free(root);
    return valid;
}

static packet_result loopback(const cf_options *options)
{
    packet_result r = {0};
    char uri[2048];
    if (!loopback_uri(options, uri, sizeof(uri), &r)) return r;
    const char *servers[] = {uri};
    rtcConfiguration cfg;memset(&cfg,0,sizeof(cfg));cfg.iceServers=servers;cfg.iceServersCount=1;cfg.iceTransportPolicy=RTC_TRANSPORT_POLICY_RELAY;cfg.disableAutoNegotiation=true;cfg.maxMessageSize=65536;loop_ctx c;memset(&c,0,sizeof(c));pthread_mutex_init(&c.mu,NULL);pthread_cond_init(&c.cv,NULL);c.sender_pc=rtcCreatePeerConnection(&cfg);c.receiver_pc=rtcCreatePeerConnection(&cfg);if(c.sender_pc<0||c.receiver_pc<0)goto fail;rtcSetUserPointer(c.sender_pc,&c);rtcSetUserPointer(c.receiver_pc,&c);rtcSetGatheringStateChangeCallback(c.sender_pc,gather_cb);rtcSetGatheringStateChangeCallback(c.receiver_pc,gather_cb);rtcSetDataChannelCallback(c.receiver_pc,dc_cb);rtcDataChannelInit di;memset(&di,0,sizeof(di));di.reliability.unordered=true;di.reliability.unreliable=true;di.reliability.maxRetransmits=0;c.sender_dc=rtcCreateDataChannelEx(c.sender_pc,"channel",&di);if(c.sender_dc<0)goto fail;rtcSetUserPointer(c.sender_dc,&c);rtcSetOpenCallback(c.sender_dc,open_cb);rtcSetLocalDescription(c.sender_pc,"offer");if(wait_gather(&c,c.sender_pc))goto fail;char*offer=get_sdp(c.sender_pc);if(!offer)goto fail;if(rtcSetRemoteDescription(c.receiver_pc,offer,"offer")<0){free(offer);goto fail;}free(offer);rtcSetLocalDescription(c.receiver_pc,"answer");if(wait_gather(&c,c.receiver_pc))goto fail;char*answer=get_sdp(c.receiver_pc);if(!answer)goto fail;if(rtcSetRemoteDescription(c.sender_pc,answer,"answer")<0){free(answer);goto fail;}free(answer);double end=mono()+15;pthread_mutex_lock(&c.mu);while((!c.sender_open||!c.receiver_open)&&mono()<end){struct timespec ts;clock_gettime(CLOCK_REALTIME,&ts);ts.tv_nsec+=100000000;if(ts.tv_nsec>=1000000000){ts.tv_sec++;ts.tv_nsec-=1000000000;}pthread_cond_timedwait(&c.cv,&c.mu,&ts);}bool opened=c.sender_open&&c.receiver_open;pthread_mutex_unlock(&c.mu);if(!opened)goto fail;for(int i=1;i<=1000;i++){char m[16];snprintf(m,sizeof(m),"%d",i);if(rtcSendMessage(c.sender_dc,m,-1)<0)goto fail;if(i%10==0)sleep_us(10000);}end=mono()+3;while(mono()<end){int got=0;pthread_mutex_lock(&c.mu);for(int i=1;i<=1000;i++)if(c.got[i])got++;pthread_mutex_unlock(&c.mu);if(got==1000)break;sleep_us(25000);}r.sent=1000;pthread_mutex_lock(&c.mu);for(int i=1;i<=1000;i++)if(c.got[i])r.received++;pthread_mutex_unlock(&c.mu);r.lost=r.sent-r.received;r.loss=(double)r.lost*100/r.sent;r.available=true;goto done;
fail:snprintf(r.reason,sizeof(r.reason),"TURN loopback negotiation failed");
done:if(c.sender_dc>0)rtcDeleteDataChannel(c.sender_dc);if(c.receiver_dc>0)rtcDeleteDataChannel(c.receiver_dc);if(c.sender_pc>0)rtcDeletePeerConnection(c.sender_pc);if(c.receiver_pc>0)rtcDeletePeerConnection(c.receiver_pc);pthread_cond_destroy(&c.cv);pthread_mutex_destroy(&c.mu);return r;}
#else
static packet_result loopback(const cf_options*o){(void)o;packet_result r={0};snprintf(r.reason,sizeof(r.reason),"C client was built without libdatachannel");return r;}
#endif

static void cf_json_string(const char *value)
{
    putchar('"');
    const unsigned char *cursor = (const unsigned char *)(value ? value : "");
    for (; *cursor; cursor++) {
        switch (*cursor) {
        case '"': fputs("\\\"", stdout); break;
        case '\\': fputs("\\\\", stdout); break;
        case '\b': fputs("\\b", stdout); break;
        case '\f': fputs("\\f", stdout); break;
        case '\n': fputs("\\n", stdout); break;
        case '\r': fputs("\\r", stdout); break;
        case '\t': fputs("\\t", stdout); break;
        default:
            if (*cursor >= 0x80) {
                char escaped[13];
                cursor += json_escape_scalar((const char *)cursor, escaped) - 1;
                fputs(escaped, stdout);
            } else if (*cursor < 0x20 || *cursor == 0x7f) {
                printf("\\u%04x", *cursor);
            } else {
                putchar(*cursor);
            }
        }
    }
    putchar('"');
}

static void json_doubles(const doubles *values)
{
    putchar('[');
    for (size_t index = 0; index < values->n; index++) {
        if (index) putchar(',');
        printf("%.6f", values->v[index]);
    }
    putchar(']');
}

static void print_latency_json(const latency_result *result)
{
    printf("{\"available\":%s,\"medianMs\":",
           result->available ? "true" : "false");
    if (result->available) printf("%.6f", result->median); else fputs("null", stdout);
    fputs(",\"p90Ms\":", stdout);
    if (result->available) printf("%.6f", result->p90); else fputs("null", stdout);
    fputs(",\"jitterMs\":", stdout);
    if (result->available) printf("%.6f", result->jitter); else fputs("null", stdout);
    fputs(",\"samplesMs\":", stdout);
    json_doubles(&result->samples);
    printf(",\"connectionReused\":%s,\"warmSamples\":%d,"
           "\"warmupRequests\":%d,\"discardedColdAttempts\":%d,"
           "\"serverTimingAdjustedSamples\":%d,"
           "\"probeTransport\":\"http\",\"probeMethod\":\"GET\","
           "\"probePath\":\"/__down\",\"httpProtocols\":[",
           result->connection_reused ? "true" : "false",
           result->warm_samples, result->warmup_requests,
           result->discarded_cold_attempts,
           result->server_timing_adjusted_samples);
    for (int index = 0; index < result->protocol_count; index++) {
        if (index) putchar(',');
        cf_json_string(result->protocols[index]);
    }
    putchar(']');
    if (!result->available && result->error[0]) {
        fputs(",\"error\":", stdout);
        cf_json_string(result->error);
    }
    putchar('}');
}

static void print_speed_json(const speed_result *result, const char *fallback_evidence)
{
    printf("{\"available\":%s,\"mbps\":",
           result->available ? "true" : "false");
    if (result->available) printf("%.6f", result->mbps); else fputs("null", stdout);
    printf(",\"windowBytes\":%" PRIu64 ",\"windowSeconds\":%.6f",
           result->window_bytes, result->window_seconds);
    fputs(",\"samplesMbps\":", stdout);
    json_doubles(&result->samples);
    fputs(",\"evidence\":", stdout);
    cf_json_string(result->evidence ? result->evidence : fallback_evidence);
    if (!result->available && result->error[0]) {
        fputs(",\"error\":", stdout);
        cf_json_string(result->error);
    }
    putchar('}');
}

static void print_transport_json(const cf_transport *transport)
{
    fputs("{\"capabilitySource\":", stdout);
    cf_json_string(transport->capability_source);
    printf(",\"providerDefaultsOnly\":%s,"
           "\"privateTransportDiscriminatorsSent\":%s,"
           "\"compatibilityQueryParameters\":["
           "\"attempt\",\"bytes\",\"compat\",\"during\",\"id\",\"seq\"],",
           transport->provider_defaults_only ? "true" : "false",
           transport->private_transport_discriminators_sent ? "true" : "false");
    fputs("\"downloadPath\":", stdout); cf_json_string(transport->download_path);
    fputs(",\"uploadPath\":", stdout); cf_json_string(transport->upload_path);
    fputs(",\"latencyPath\":", stdout); cf_json_string(transport->latency_path);
    fputs(",\"bytesParameter\":", stdout); cf_json_string(transport->bytes_parameter);
    fputs(",\"uploadPayload\":", stdout); cf_json_string(transport->upload_payload);
    fputs(",\"selection\":{\"downloadPayloadRequested\":", stdout);
    cf_json_string(transport->requested_payload);
    fputs(",\"downloadPayload\":", stdout); cf_json_string(transport->selected_payload);
    fputs(",\"downloadPayloadEvidence\":", stdout); cf_json_string(transport->payload_evidence);
    fputs(",\"downloadFramingRequested\":", stdout); cf_json_string(transport->requested_framing);
    fputs(",\"downloadFraming\":", stdout); cf_json_string(transport->selected_framing);
    fputs(",\"downloadFramingEvidence\":", stdout); cf_json_string(transport->framing_evidence);
    printf(",\"downloadChunkBytesRequested\":%zu,\"downloadChunkBytes\":",
           transport->requested_chunk_bytes);
    if (transport->chunk_bytes_present) printf("%zu", transport->chunk_bytes); else fputs("null", stdout);
    if (transport->chunk_evidence[0]) {
        fputs(",\"downloadChunkBytesEvidence\":", stdout);
        cf_json_string(transport->chunk_evidence);
    }
    fputs(",\"downloadFlushRequested\":", stdout); cf_json_string(transport->requested_flush);
    fputs(",\"downloadFlush\":", stdout);
    if (transport->flush_present) fputs(transport->flush ? "true" : "false", stdout); else fputs("null", stdout);
    if (transport->flush_evidence[0]) {
        fputs(",\"downloadFlushEvidence\":", stdout);
        cf_json_string(transport->flush_evidence);
    }
    fputs("},\"antiTransform\":{", stdout);
    printf("\"transportCompressionDisabled\":%s,",
           transport->transport_compression_disabled ? "true" : "false");
    fputs("\"requestAcceptEncoding\":", stdout); cf_json_string(transport->request_accept_encoding);
    fputs(",\"requestCacheControl\":", stdout); cf_json_string(transport->request_cache_control);
    fputs(",\"requestPragma\":", stdout); cf_json_string(transport->request_pragma);
    fputs(",\"uploadContentEncoding\":", stdout); cf_json_string(transport->upload_content_encoding);
    fputs(",\"responseContentEncoding\":", stdout); cf_json_string(transport->response_content_encoding);
    printf(",\"responseNoStore\":%s,\"responseNoTransform\":%s,"
           "\"proxyBufferSuppressionObserved\":%s}}",
           transport->response_no_store ? "true" : "false",
           transport->response_no_transform ? "true" : "false",
           transport->proxy_buffer_suppression_observed ? "true" : "false");
}

static const char *number_or_na(bool available, double value, char *buffer_value,
                                size_t capacity)
{
    if (!available) {
        snprintf(buffer_value, capacity, "%s", "N/A");
    } else {
        snprintf(buffer_value, capacity, "%.2f", value);
    }
    return buffer_value;
}

static void cf_rate(const char *name, const speed_result *speed)
{
    /* The aggregate is a single common window, not a per-request percentile. */
    report_rate(name, speed->mbps, &speed->mbps, speed->available ? 1 : 0);
    if (speed->error[0]) report_field("Transfer error", speed->error);
}

static void cf_window(const char *name, const speed_result *speed)
{
    if (!speed->available) return;
    char label[32];
    snprintf(label, sizeof(label), "%s requests", name);
    report_average(label, speed->samples.v, speed->samples.n);
    report_window(name, 1, speed->mbps, speed->window_seconds * 1000,
                  speed->workers, speed->samples.n, speed->window_bytes, speed->request_bytes);
    snprintf(label, sizeof(label), "%s total", name);
    report_total(label, speed->window_seconds * 1000, speed->samples.n, speed->window_bytes);
}

static void cf_rtt(const char *label, const latency_result *r, double summary)
{
    report_rtt(label, summary, r->samples.v, r->available ? r->samples.n : 0);
    if (r->error[0]) report_field("Probe error", r->error);
}

static void cf_samples(const char *condition, const latency_result *r, const speed_result *speed)
{
    for (size_t i = 0; i < r->samples.n; i++)
        printf(FIELD "%s  %.3f ms  http  reused=yes\n", "RTT probe", condition, r->samples.v[i]);
    if (!speed) return;
    for (size_t i = 0; i < speed->samples.n; i++)
        printf(FIELD "%s  %.2f Mbps  bytes=%zu\n", "Transfer", condition,
               speed->samples.v[i], speed->request_bytes);
}

static void cf_probes(const latency_result *idle, const latency_result *down,
                      const latency_result *up)
{
    const latency_result *all[] = {idle, down, up};
    int warm = 0, cold = 0, primed = 0, adjusted = 0;
    for (size_t i = 0; i < 3; i++) {
        warm += all[i]->warm_samples;
        cold += all[i]->discarded_cold_attempts;
        primed += all[i]->warmup_requests;
        adjusted += all[i]->server_timing_adjusted_samples;
    }
    for (int i = 0; i < idle->protocol_count; i++)
        report_field("HTTP", idle->protocols[i]);
    report_field("Latency transport", "http");
    report_field("Probe path", "/__down?bytes=0");
    report_field("Probe timing", "request to first byte");
    printf(FIELD "%d  reused=%d  websocket=0  http=%d\n", "RTT probes", warm, warm, warm);
    printf(FIELD "%d  discarded_cold=%d  server_adjusted=%d\n",
           "Probe warmups", primed, cold, adjusted);
}

static void print_result(const cf_options *options, const cf_transport *transport,
                         latency_result latency, speed_result download,
                         speed_result upload, latency_result download_loaded,
                         latency_result upload_loaded, packet_result packet)
{
    char a[32], b[32], c[32], d[32], e[32], f[32];
    if (options->json) {
        fputs("{\"provider\":\"cloudflare\","
              "\"measurementContract\":\"cloudflare-http-v2\","
              "\"uploadEvidence\":\"client-observed-complete-body\","
              "\"packetTopology\":\"turn-loopback\",\"server\":", stdout);
        cf_json_string(options->server);
        fputs(",\"latency\":", stdout); print_latency_json(&latency);
        fputs(",\"download\":", stdout); print_speed_json(&download, "exact-response-byte-count");
        fputs(",\"upload\":", stdout); print_speed_json(&upload, "client-observed-complete-body");
        fputs(",\"downloadLoadedLatency\":", stdout); print_latency_json(&download_loaded);
        fputs(",\"uploadLoadedLatency\":", stdout); print_latency_json(&upload_loaded);
        fputs(",\"packetLoss\":{", stdout);
        printf("\"available\":%s,\"transport\":\"webrtc-datachannel-turn-udp\","
               "\"topology\":\"turn-loopback\",\"protocol\":\"cloudflare-loopback-v1\","
               "\"sent\":%d,\"received\":%d,\"transactionLossPercent\":",
               packet.available ? "true" : "false", packet.sent, packet.received);
        if (packet.available) printf("%.6f", packet.loss); else fputs("null", stdout);
        fputs(",\"forwardLossPercent\":null,\"reverseAcknowledgementLossPercent\":null", stdout);
        if (!packet.available) {
            fputs(",\"reason\":", stdout); cf_json_string(packet.reason);
        }
        fputs("},\"httpTransport\":", stdout);
        print_transport_json(transport);
        fputs("}\n", stdout);
        return;
    }
    if (options->csv) {
        fputs("provider,contract,server,latency_ms,download_mbps,upload_mbps,download_loaded_ms,upload_loaded_ms,packet_loss_percent,packet_topology\n", stdout);
        fputs("cloudflare,cloudflare-http-v2,", stdout);
        report_text(stdout, options->server);
        printf(",%s,%s,%s,%s,%s,%s,turn-loopback\n",
               number_or_na(latency.available, latency.median, a, sizeof(a)),
               number_or_na(download.available, download.mbps, b, sizeof(b)),
               number_or_na(upload.available, upload.mbps, c, sizeof(c)),
               number_or_na(download_loaded.available, download_loaded.p90, d, sizeof(d)),
               number_or_na(upload_loaded.available, upload_loaded.p90, e, sizeof(e)),
               number_or_na(packet.available, packet.loss, f, sizeof(f)));
        return;
    }
    if (options->quiet) {
        printf("%s %s %s %s cloudflare\n",
               number_or_na(download.available, download.mbps, a, sizeof(a)),
               number_or_na(upload.available, upload.mbps, b, sizeof(b)),
               number_or_na(latency.available, latency.median, c, sizeof(c)),
               number_or_na(packet.available, packet.loss, d, sizeof(d)));
        return;
    }
    report_field("Packet topology", "turn-loopback");
    report_loss("Packet loss", packet.available, packet.loss, packet.sent, packet.received);
    if (!packet.available) report_field("Packet test", options->skip_packet ? "Skipped" : packet.reason);
    report_duration((mono() - options->started) * 1000);
}

static void cf_direction_report(const cf_options *options, bool upload,
                                const speed_result *speed, const latency_result *loaded,
                                const latency_result *idle)
{
    const char *name = upload ? "Upload" : "Download";
    cf_window(name, speed);
    cf_rate(name, speed);
    cf_rtt(upload ? "Upload RTT" : "Download RTT", loaded, loaded->p90);
    report_latency_change(upload ? "Upload delay" : "Download delay", idle->median, loaded->p90);
    if (upload) report_field("Upload evidence", speed->evidence);
    if (options->verbose) cf_samples(upload ? "upload" : "download", loaded, speed);
    putchar('\n');
}

static void free_latency_result(latency_result *result)
{
    free(result->samples.v);
    memset(&result->samples, 0, sizeof(result->samples));
}

static void free_speed_result(speed_result *result)
{
    free(result->samples.v);
    memset(&result->samples, 0, sizeof(result->samples));
}

int ns_cloudflare_dispatch(int *argc, char ***argv)
{
    cf_options options;
    memset(&options, 0, sizeof(options));
    if (parse_provider(&options, argc, argv) != 0) {
        fprintf(stderr, "netspeed: invalid provider arguments\n");
        return 2;
    }
    for (int index = 1; index < *argc; index++) {
        if (strcmp((*argv)[index], "--help") == 0 ||
            strcmp((*argv)[index], "-h") == 0 ||
            strcmp((*argv)[index], "--version") == 0 ||
            strcmp((*argv)[index], "-V") == 0 ||
            strcmp((*argv)[index], "-version") == 0) {
            return -1;
        }
    }
    if (strcasecmp(options.provider, "netspeed") == 0) {
        setenv("NETSPEED_SELECTED_PROVIDER", "netspeed", 1);
        return -1;
    }
    if (strcasecmp(options.provider, "auto") != 0 &&
        strcasecmp(options.provider, "cloudflare") != 0) {
        fprintf(stderr, "netspeed: invalid --provider value %s\n",
                options.provider);
        return 2;
    }
    if (curl_global_init(CURL_GLOBAL_DEFAULT) != CURLE_OK) {
        fprintf(stderr, "netspeed: failed to initialize libcurl\n");
        return 1;
    }
    /* Keep the probe connection separate from all throughput handles. */
    atomic_bool rate_limited = false;
    options.rate_limited = &rate_limited;
    cf_http_session probes, pool[CF_MAX_WORKERS] = {0};
    cf_http_session_init(&probes, &options);
    if (!probes.easy) {
        curl_global_cleanup();
        return 1;
    }
    options.started_ms = timing_now_ms();
    options.started = mono();
    options.deadline = options.started + (double)options.timeout_ms / 1000.0;
    options.text_mode = !options.json && !options.csv && !options.quiet;
    output_t output = {.quiet = options.quiet, .verbose = options.verbose,
                       .no_spinner = options.no_spinner, .text_mode = options.text_mode};
    options.progress = ns_progress_start(&output, "provider discovery");
    if (strcasecmp(options.provider, "auto") == 0) {
        bool netspeed = false;
        bool incompatible = false;
        bool cloudflare = false;
        if (probe_provider(&probes, &netspeed, &incompatible, &cloudflare) != 0 ||
            netspeed || incompatible || !cloudflare) {
            ns_progress_stop();
            cf_http_session_cleanup(&probes);
            curl_global_cleanup();
            if (atomic_load(&rate_limited)) {
                fprintf(stderr, "netspeed: %s\n", CF_RATE_LIMIT);
                return 1;
            }
            setenv("NETSPEED_SELECTED_PROVIDER", "netspeed", 1);
            return -1;
        }
    }

    if (options.text_mode) {
        char started[48];
        timing_format_rfc3339_ms(options.started_ms, started, sizeof(started));
        ns_progress_pause();
        report_header("cloudflare", "cloudflare-http-v2", options.server, started);
        ns_progress_resume("transport");
    }
    cf_transport transport;
    char transport_error[512] = {0};
    int transport_status = probe_transport(&probes, &transport,
                                           transport_error,
                                           sizeof(transport_error));
    if (transport_status != CF_OK) {
        ns_progress_stop();
        cf_http_session_cleanup(&probes);
        fprintf(stderr, "netspeed: %s\n", transport_error);
        curl_global_cleanup();
        return transport_status == CF_CONTROL_ERROR ? 2 : 1;
    }

    if (options.text_mode) {
        ns_progress_pause();
        printf(FIELD "%s  %s  source=%s\n", "Download mode", transport.selected_payload,
               transport.selected_framing, transport.capability_source);
        report_field("Rate statistic", "single aggregate window");
        report_field("RTT statistic", "idle median, loaded p90");
        putchar('\n');
        ns_progress_resume("idle latency");
    }
    latency_result latency = idle_latency(&probes, &transport);
    if (options.text_mode) {
        ns_progress_pause();
        cf_rtt("Idle RTT", &latency, latency.median);
        if (latency.available) printf(FIELD "%.3f ms\n", "Jitter", latency.jitter);
        else report_field("Jitter", "N/A");
        if (options.verbose) cf_samples("unloaded", &latency, NULL);
        putchar('\n');
        ns_progress_resume(options.upload_only ? "upload" : "download");
    }
    latency_result download_loaded = {0};
    latency_result upload_loaded = {0};
    speed_result download = {0};
    speed_result upload = {0};
    if (!options.upload_only) {
        download = direction(&probes, pool, &transport, false, latency.median,
                             &download_loaded);
    }
    if (options.text_mode) {
        ns_progress_pause();
        cf_direction_report(&options, false, &download, &download_loaded, &latency);
        ns_progress_resume(options.download_only ? "finishing" : "upload");
    }
    if (!options.download_only) {
        upload = direction(&probes, pool, &transport, true, latency.median,
                           &upload_loaded);
    }

    if (options.text_mode) {
        ns_progress_pause();
        cf_direction_report(&options, true, &upload, &upload_loaded, &latency);
        cf_probes(&latency, &download_loaded, &upload_loaded);
        putchar('\n');
        ns_progress_resume(options.skip_packet ? "finishing" : "packet path");
    }
    for (int index = 0; index < CF_MAX_WORKERS; index++)
        cf_http_session_cleanup(&pool[index]);
    cf_http_session_cleanup(&probes);
    packet_result packet;
    if (options.skip_packet || atomic_load(&rate_limited)) {
        memset(&packet, 0, sizeof(packet));
        snprintf(packet.reason, sizeof(packet.reason), "%s",
                 options.skip_packet ? "skipped by request" : "skipped after " CF_RATE_LIMIT);
    } else {
        packet = loopback(&options);
    }
    ns_progress_stop();
    print_result(&options, &transport, latency, download, upload,
                 download_loaded, upload_loaded, packet);

    int status = !latency.available ||
                         (!options.upload_only && !download.available) ||
                         (!options.download_only && !upload.available)
                     ? 1
                     : 0;
    free_latency_result(&latency);
    free_latency_result(&download_loaded);
    free_latency_result(&upload_loaded);
    free_speed_result(&download);
    free_speed_result(&upload);
    curl_global_cleanup();
    return status;
}
