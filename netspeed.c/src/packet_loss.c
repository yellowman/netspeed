/*
 * packet_loss.c - Exact-size WebRTC transaction/forward/reverse loss test.
 */
#include "packet_loss.h"

#include "json.h"
#include "stats.h"
#include "timing.h"

#include <inttypes.h>
#include <math.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>

#ifdef NETSPEED_HAVE_LIBDATACHANNEL
#include <rtc/rtc.h>
#include <unistd.h>
#endif

#define PACKET_HEADER_SIZE 32
#define PACKET_TYPE_PROBE 1
#define PACKET_TYPE_ACK 2
#define CONTROL_BODY_LIMIT (1024U * 1024U)

static void write_u16(uint8_t *destination, uint16_t value)
{
    destination[0] = (uint8_t)(value >> 8);
    destination[1] = (uint8_t)value;
}

static void write_u32(uint8_t *destination, uint32_t value)
{
    destination[0] = (uint8_t)(value >> 24);
    destination[1] = (uint8_t)(value >> 16);
    destination[2] = (uint8_t)(value >> 8);
    destination[3] = (uint8_t)value;
}

static void write_u64(uint8_t *destination, uint64_t value)
{
    for (int index = 7; index >= 0; index--) {
        destination[index] = (uint8_t)value;
        value >>= 8;
    }
}

static uint16_t read_u16(const uint8_t *source)
{
    return (uint16_t)((uint16_t)source[0] << 8 | source[1]);
}

static uint32_t read_u32(const uint8_t *source)
{
    return (uint32_t)source[0] << 24 | (uint32_t)source[1] << 16 |
           (uint32_t)source[2] << 8 | source[3];
}

static uint64_t read_u64(const uint8_t *source)
{
    uint64_t value = 0;
    for (int index = 0; index < 8; index++) {
        value = (value << 8) | source[index];
    }
    return value;
}

static void encode_frame(uint8_t frame[NETSPEED_PACKET_FRAME_SIZE], uint8_t type,
                         uint32_t sequence, int64_t sent_at_ms, int64_t received_at_ms)
{
    memset(frame, 0, NETSPEED_PACKET_FRAME_SIZE);
    memcpy(frame, "NSPL", 4);
    frame[4] = NETSPEED_PACKET_FRAME_VERSION;
    frame[5] = type;
    write_u16(frame + 6, PACKET_HEADER_SIZE);
    write_u32(frame + 8, sequence);
    write_u64(frame + 12, (uint64_t)sent_at_ms);
    write_u64(frame + 20, (uint64_t)received_at_ms);
    write_u32(frame + 28, NETSPEED_PACKET_FRAME_SIZE);
    for (size_t index = PACKET_HEADER_SIZE; index < NETSPEED_PACKET_FRAME_SIZE; index++) {
        frame[index] = (uint8_t)(((uint64_t)sequence + (uint64_t)index * 31U) & 0xffU);
    }
}

void packet_frame_encode_probe(uint8_t frame[NETSPEED_PACKET_FRAME_SIZE],
                               uint32_t sequence, int64_t sent_at_ms)
{
    encode_frame(frame, PACKET_TYPE_PROBE, sequence, sent_at_ms, 0);
}

int packet_frame_decode(const uint8_t frame[NETSPEED_PACKET_FRAME_SIZE], size_t size,
                        bool *acknowledgement, uint32_t *sequence,
                        int64_t *sent_at_ms, int64_t *received_at_ms)
{
    if (!frame || size != NETSPEED_PACKET_FRAME_SIZE || memcmp(frame, "NSPL", 4) != 0 ||
        frame[4] != NETSPEED_PACKET_FRAME_VERSION ||
        read_u16(frame + 6) != PACKET_HEADER_SIZE ||
        read_u32(frame + 28) != NETSPEED_PACKET_FRAME_SIZE) {
        return -1;
    }
    if (frame[5] != PACKET_TYPE_PROBE && frame[5] != PACKET_TYPE_ACK) {
        return -1;
    }
    uint32_t decoded_sequence = read_u32(frame + 8);
    for (size_t index = PACKET_HEADER_SIZE; index < NETSPEED_PACKET_FRAME_SIZE; index++) {
        uint8_t expected = (uint8_t)(((uint64_t)decoded_sequence + (uint64_t)index * 31U) & 0xffU);
        if (frame[index] != expected) {
            return -1;
        }
    }
    if (acknowledgement) *acknowledgement = frame[5] == PACKET_TYPE_ACK;
    if (sequence) *sequence = decoded_sequence;
    if (sent_at_ms) *sent_at_ms = (int64_t)read_u64(frame + 12);
    if (received_at_ms) *received_at_ms = (int64_t)read_u64(frame + 20);
    return 0;
}

#ifdef NETSPEED_HAVE_LIBDATACHANNEL
static double loss_percent(int sent, int received)
{
    if (sent <= 0) return 0;
    if (received < 0) received = 0;
    if (received > sent) received = sent;
    return (double)(sent - received) / (double)sent * 100.0;
}
#endif

static void unavailable(packet_loss_result_t *result, const char *reason)
{
    memset(result, 0, sizeof(*result));
    result->unavailable = true;
    result->frame_size_bytes = NETSPEED_PACKET_FRAME_SIZE;
    snprintf(result->reason, sizeof(result->reason), "%s", reason);
}

#ifndef NETSPEED_HAVE_LIBDATACHANNEL
int packet_loss_run(const packet_loss_config_t *config, packet_loss_result_t *result,
                    char *error, size_t error_len)
{
    (void)config;
    (void)error;
    (void)error_len;
    unavailable(result,
                "this C build lacks libdatachannel; rebuild with WEBRTC=yes for the protocol-v2 packet test");
    return ERR_OK;
}
#else

typedef struct {
    char username[256];
    char credential[256];
    int ttl_sec;
    char servers[MAX_ICE_SERVERS][MAX_ICE_SERVER_LEN];
    char tcp_fallback[MAX_ICE_SERVER_LEN];
    int server_count;
} turn_credentials_t;

typedef struct {
    bool ok;
    int protocol_version;
    int frame_size_bytes;
    int forward_received;
    int acknowledgements_sent;
    int duplicate_frames;
    int invalid_frames;
    int ack_send_failures;
    int ack_buffered_bytes;
} packet_report_t;

typedef struct {
    pthread_mutex_t mutex;
    const timing_event_t *wake;
    int pc;
    int dc;
    bool gathering_complete;
    bool open;
    bool failed;
    bool closed;
    bool ack_seen[PACKET_LOSS_COUNT];
    bool sent_valid[PACKET_LOSS_COUNT];
    struct timespec sent_monotonic[PACKET_LOSS_COUNT];
    double rtts[PACKET_LOSS_COUNT];
    int ack_count;
    int rtt_count;
    unsigned int progress;
    int through;
    int64_t last_advance_ms;
    double baseline_ms;
    double latest_ms;
    bool waiting;
    int window_waits;
    int buffer_waits;
} rtc_state_t;

static bool config_canceled(const packet_loss_config_t *config)
{
    return (config->aborted && *config->aborted) || !timing_before_deadline(&config->deadline);
}

static int parse_turn_credentials(const char *body, turn_credentials_t *credentials)
{
    json_value_t *root = json_parse(body ? body : "");
    if (!root) return -1;
    memset(credentials, 0, sizeof(*credentials));
    const char *value = json_get_string(root, "username");
    if (value) snprintf(credentials->username, sizeof(credentials->username), "%s", value);
    value = json_get_string(root, "credential");
    if (value) snprintf(credentials->credential, sizeof(credentials->credential), "%s", value);
    value = json_get_string(root, "tcpFallback");
    if (value && strncmp(value, "turn:", 5) == 0 && strstr(value, "?transport=tcp"))
        snprintf(credentials->tcp_fallback, sizeof(credentials->tcp_fallback), "%s", value);
    credentials->ttl_sec = json_get_int(root, "ttlSec", 0);
    json_value_t *servers = json_get(root, "servers");
    if (servers && servers->type == JSON_ARRAY) {
        for (json_element_t *element = servers->u.array;
             element && credentials->server_count < MAX_ICE_SERVERS;
             element = element->next) {
            if (element->value && element->value->type == JSON_STRING) {
                snprintf(credentials->servers[credentials->server_count], MAX_ICE_SERVER_LEN,
                         "%s", element->value->u.string);
                credentials->server_count++;
            }
        }
    }
    json_free(root);
    return credentials->server_count > 0 ? 0 : -1;
}

static int fetch_turn_credentials(const packet_loss_config_t *config,
                                  turn_credentials_t *credentials,
                                  char *error, size_t error_len)
{
    http_session_t session;
    http_session_init(&session, config->http);
    if (!session.easy) return ERR_MEMORY;
    http_response_t response;
    int result = http_get_json(&session, "/api/turn/credentials", CONTROL_BODY_LIMIT, &response);
    if (result != ERR_OK) {
        snprintf(error, error_len, "TURN credential request failed: %s", http_session_error(&session));
    } else if (response.status_code != 200) {
        snprintf(error, error_len, "TURN credential request returned HTTP %d", response.status_code);
        result = ERR_HTTP;
    } else if (strncasecmp(response.content_type, "application/json", 16) != 0) {
        snprintf(error, error_len, "TURN credential response was not JSON");
        result = ERR_PROTOCOL;
    } else if (parse_turn_credentials(response.body, credentials) != 0) {
        snprintf(error, error_len, "TURN credential response was incomplete");
        result = ERR_PARSE;
    }
    http_response_free(&response);
    http_session_cleanup(&session);
    return result;
}

static bool has_turn_server(const turn_credentials_t *credentials)
{
    for (int index = 0; index < credentials->server_count; index++) {
        if (strncasecmp(credentials->servers[index], "turn:", 5) == 0 ||
            strncasecmp(credentials->servers[index], "turns:", 6) == 0) {
            return true;
        }
    }
    return false;
}

static char *credential_uri(http_session_t *session, const char *server,
                            const char *username, const char *credential)
{
    if (strncasecmp(server, "turn:", 5) != 0 && strncasecmp(server, "turns:", 6) != 0) {
        /* Standalone STUN URLs cannot produce a relay candidate. */
        return NULL;
    }
    size_t scheme_len = strncasecmp(server, "turns:", 6) == 0 ? 6 : 5;
    char *escaped_user = http_escape(session, username);
    char *escaped_credential = http_escape(session, credential);
    if (!escaped_user || !escaped_credential) {
        curl_free(escaped_user);
        curl_free(escaped_credential);
        return NULL;
    }
    size_t needed = strlen(server) + strlen(escaped_user) + strlen(escaped_credential) + 3;
    char *result = malloc(needed);
    if (result) {
        snprintf(result, needed, "%.*s%s:%s@%s", (int)scheme_len, server,
                 escaped_user, escaped_credential, server + scheme_len);
    }
    curl_free(escaped_user);
    curl_free(escaped_credential);
    return result;
}

static void RTC_API gathering_callback(int pc, rtcGatheringState state, void *opaque)
{
    (void)pc;
    rtc_state_t *rtc = opaque;
    pthread_mutex_lock(&rtc->mutex);
    if (state == RTC_GATHERING_COMPLETE) rtc->gathering_complete = true;
    timing_event_signal(rtc->wake);
    pthread_mutex_unlock(&rtc->mutex);
}

static void RTC_API state_callback(int pc, rtcState state, void *opaque)
{
    (void)pc;
    rtc_state_t *rtc = opaque;
    pthread_mutex_lock(&rtc->mutex);
    if (state == RTC_FAILED || state == RTC_DISCONNECTED) rtc->failed = true;
    if (state == RTC_CLOSED) rtc->closed = true;
    timing_event_signal(rtc->wake);
    pthread_mutex_unlock(&rtc->mutex);
}

static void RTC_API open_callback(int id, void *opaque)
{
    (void)id;
    rtc_state_t *rtc = opaque;
    pthread_mutex_lock(&rtc->mutex);
    rtc->open = true;
    timing_event_signal(rtc->wake);
    pthread_mutex_unlock(&rtc->mutex);
}

static void RTC_API closed_callback(int id, void *opaque)
{
    (void)id;
    rtc_state_t *rtc = opaque;
    pthread_mutex_lock(&rtc->mutex);
    rtc->closed = true;
    timing_event_signal(rtc->wake);
    pthread_mutex_unlock(&rtc->mutex);
}

static void RTC_API error_callback(int id, const char *message, void *opaque)
{
    (void)id;
    (void)message;
    rtc_state_t *rtc = opaque;
    pthread_mutex_lock(&rtc->mutex);
    rtc->failed = true;
    timing_event_signal(rtc->wake);
    pthread_mutex_unlock(&rtc->mutex);
}

static void RTC_API drained_callback(int id, void *opaque)
{
    (void)id;
    rtc_state_t *rtc = opaque;
    pthread_mutex_lock(&rtc->mutex);
    rtc->progress++;
    if (rtc->waiting) timing_event_signal(rtc->wake);
    pthread_mutex_unlock(&rtc->mutex);
}

static void RTC_API message_callback(int id, const char *message, int size, void *opaque)
{
    (void)id;
    rtc_state_t *rtc = opaque;
    if (size != NETSPEED_PACKET_FRAME_SIZE || !message) return;
    bool acknowledgement = false;
    uint32_t sequence = 0;
    if (packet_frame_decode((const uint8_t *)message, (size_t)size, &acknowledgement,
                            &sequence, NULL, NULL) != 0 || !acknowledgement ||
        sequence >= PACKET_LOSS_COUNT) {
        return;
    }
    struct timespec now;
    timing_now(&now);
    pthread_mutex_lock(&rtc->mutex);
    if (!rtc->ack_seen[sequence] && rtc->sent_valid[sequence]) {
        double rtt_ms = timing_diff_ms(&rtc->sent_monotonic[sequence], &now);
        rtc->ack_seen[sequence] = true;
        rtc->ack_count++;
        if ((int)sequence >= rtc->through) {
            if (rtc->through == 0 || rtt_ms < rtc->baseline_ms)
                rtc->baseline_ms = rtt_ms;
            rtc->latest_ms = rtt_ms;
            rtc->through = (int)sequence + 1;
            rtc->last_advance_ms = (int64_t)now.tv_sec * 1000 + now.tv_nsec / 1000000;
        }
        rtc->progress++;
        if (rtt_ms > 0 && rtt_ms < 30000)
            rtc->rtts[rtc->rtt_count++] = rtt_ms;
        if (rtc->waiting) timing_event_signal(rtc->wake);
    }
    pthread_mutex_unlock(&rtc->mutex);
}

static int64_t packet_deadline(const packet_loss_config_t *config, int timeout_ms)
{
    int64_t end = timing_monotonic_ms() + timeout_ms;
    int64_t limit = (int64_t)config->deadline.tv_sec * 1000 +
                    config->deadline.tv_nsec / 1000000;
    return end < limit ? end : limit;
}

/* Gate only on excess lead AND increased RTT on advancing replies.
 * Loss or a high but steady path RTT alone must not change cadence. */
#define QUEUE_HEADROOM_MS 320
#define FEEDBACK_LIFETIME_MS 1000

static int64_t probe_time_ms(const struct timespec *ts)
{
    return (int64_t)ts->tv_sec * 1000 + ts->tv_nsec / 1000000;
}

static bool wait_probe_slot(const packet_loss_config_t *config, rtc_state_t *rtc, int sent)
{
    if (sent) {
        int64_t due = probe_time_ms(&rtc->sent_monotonic[sent - 1]) + PACKET_LOSS_INTERVAL_MS;
        int64_t delay = due - timing_monotonic_ms();
        if (delay > 0) timing_sleep_ms((int)delay);
    }
    bool waited = false;
    while (!config_canceled(config)) {
        pthread_mutex_lock(&rtc->mutex);
        bool failed = rtc->failed || rtc->closed;
        int64_t until = 0;
        double threshold = rtc->baseline_ms + QUEUE_HEADROOM_MS;
        if (rtc->latest_ms >= threshold &&
            (sent - rtc->through) * PACKET_LOSS_INTERVAL_MS >= threshold)
            until = rtc->last_advance_ms + FEEDBACK_LIFETIME_MS;
        rtc->waiting = !failed && until > timing_monotonic_ms();
        bool ready = !rtc->waiting;
        pthread_mutex_unlock(&rtc->mutex);
        if (failed || ready) return !failed;
        if (!waited) rtc->window_waits++;
        waited = true;
        int64_t deadline = probe_time_ms(&config->deadline);
        timing_event_wait(rtc->wake, until < deadline ? until : deadline);
    }
    return false;
}

#define PROBE_HIGH_WATER (48 * NETSPEED_PACKET_FRAME_SIZE)
#define PROBE_BUFFER_LIMIT (64 * NETSPEED_PACKET_FRAME_SIZE)

/* Arm the wake before rechecking the queue. Never call libdatachannel
 * under the callback mutex. A low-water event can arrive without an ACK. */
static int wait_send_buffer(const packet_loss_config_t *config, rtc_state_t *rtc)
{
    int amount = rtcGetBufferedAmount(rtc->dc);
    if (amount < PROBE_HIGH_WATER || amount >= PROBE_BUFFER_LIMIT) return amount;
    rtc->buffer_waits++;
    int64_t end = packet_deadline(config, PACKET_LOSS_DRAIN_MS);
    pthread_mutex_lock(&rtc->mutex);
    rtc->waiting = true;
    pthread_mutex_unlock(&rtc->mutex);
    for (;;) {
        amount = rtcGetBufferedAmount(rtc->dc);
        pthread_mutex_lock(&rtc->mutex);
        bool failed = rtc->failed || rtc->closed;
        pthread_mutex_unlock(&rtc->mutex);
        if (failed || config_canceled(config)) {
            amount = -1;
            break;
        }
        if (amount < PROBE_HIGH_WATER || amount >= PROBE_BUFFER_LIMIT ||
            timing_monotonic_ms() >= end) break;
        timing_event_wait(rtc->wake, end);
    }
    pthread_mutex_lock(&rtc->mutex);
    rtc->waiting = false;
    pthread_mutex_unlock(&rtc->mutex);
    return amount;
}

static void record_pacing(packet_loss_result_t *result, const rtc_state_t *rtc)
{
    result->window_waits = rtc->window_waits;
    result->buffer_waits = rtc->buffer_waits;
    for (int i = 1; i < result->sent; ++i) {
        int64_t gap = probe_time_ms(&rtc->sent_monotonic[i]) -
                      probe_time_ms(&rtc->sent_monotonic[i - 1]);
        result->send_duration_ms += gap;
        if (gap > result->max_send_gap_ms) result->max_send_gap_ms = gap;
    }
}

/* The pipe coalesces notifications. Only a new ACK or a drained send
 * buffer extends the quiet interval, never past the absolute deadline. */
static const char *wait_replies(const packet_loss_config_t *config, rtc_state_t *rtc,
                                int submitted, bool tcp)
{
    int64_t hard = packet_deadline(config, tcp ? 1500 : 2 * PACKET_LOSS_DRAIN_MS);
    int64_t idle = packet_deadline(config, PACKET_LOSS_DRAIN_MS);
    unsigned int progress = 0;
    while (!config_canceled(config)) {
        pthread_mutex_lock(&rtc->mutex);
        rtc->waiting = true;
        bool complete = rtc->ack_count == submitted;
        bool failed = rtc->failed || rtc->closed;
        unsigned int current = rtc->progress;
        pthread_mutex_unlock(&rtc->mutex);
        if (complete) return "acknowledged";
        if (failed) return "interrupted";
        if (progress != current) idle = packet_deadline(config, PACKET_LOSS_DRAIN_MS);
        progress = current;
        int64_t now = timing_monotonic_ms();
        if (!tcp && idle <= hard && now >= idle) return "quiet";
        if (now >= hard) return "deadline";
        timing_event_wait(rtc->wake, !tcp && idle < hard ? idle : hard);
    }
    return "interrupted";
}

static bool wait_flag(const packet_loss_config_t *config, rtc_state_t *rtc,
                      bool *field, int timeout_ms)
{
    int64_t deadline = packet_deadline(config, timeout_ms);
    while (!config_canceled(config)) {
        pthread_mutex_lock(&rtc->mutex);
        bool value = *field;
        bool failed = rtc->failed || rtc->closed;
        pthread_mutex_unlock(&rtc->mutex);
        if (failed) return false;
        if (value) return true;
        if (!timing_event_wait(rtc->wake, deadline)) return false;
    }
    return false;
}

static char *local_description(int pc)
{
    int size = rtcGetLocalDescription(pc, NULL, 0);
    if (size <= 0) return NULL;
    char *description = malloc((size_t)size);
    if (!description) return NULL;
    if (rtcGetLocalDescription(pc, description, size) < 0) {
        free(description);
        return NULL;
    }
    return description;
}

/* Check the actual candidate, not merely the requested ICE policy. */
static bool is_relay_candidate(const char *candidate)
{
    size_t length = strcspn(candidate, "\r\n");
    const char *type = strstr(candidate, " typ ");
    return type && type < candidate + length &&
           strncmp(type, " typ relay", 10) == 0 &&
           (type[10] == ' ' || type[10] == '\r' || type[10] == '\n' || type[10] == '\0');
}

static bool offer_has_relay(const char *sdp)
{
    for (const char *line = sdp; *line; ) {
        if (strncmp(line, "a=candidate:", 12) == 0 && is_relay_candidate(line)) return true;
        line = strchr(line, '\n');
        if (!line) break;
        line++;
    }
    return false;
}

static bool udp_candidate(const char *candidate)
{
    char protocol[8];
    return sscanf(candidate, "%*s %*u %7s", protocol) == 1 &&
           strcasecmp(protocol, "udp") == 0 && strstr(candidate, " typ ");
}

static bool selected_path(int pc, bool relay)
{
    char local[2048], remote[2048];
    return rtcGetSelectedCandidatePair(pc, local, sizeof(local), remote, sizeof(remote)) >= 0 &&
           udp_candidate(local) && udp_candidate(remote) && !is_relay_candidate(remote) &&
           is_relay_candidate(local) == relay;
}

static void cancel_test(const packet_loss_config_t *config, const char *id)
{
    json_writer_t writer;
    json_writer_init(&writer);
    json_start_object(&writer);
    json_kv_string(&writer, "testId", id);
    json_end_object(&writer);
    http_session_t session;
    http_session_init(&session, config->http);
    http_response_t response = {0};
    if (session.easy)
        http_post_json(&session, "/api/packet-test/cancel", json_writer_string(&writer),
                       CONTROL_BODY_LIMIT, &response);
    http_response_free(&response);
    http_session_cleanup(&session);
    json_writer_free(&writer);
}

static char *exchange_offer(const packet_loss_config_t *config, const char *sdp, bool negotiated,
                            char *test_id, size_t test_id_len,
                            char *error, size_t error_len)
{
    json_writer_t writer;
    json_writer_init(&writer);
    json_start_object(&writer);
    json_kv_string(&writer, "sdp", sdp);
    json_kv_string(&writer, "type", "offer");
    json_kv_string(&writer, "testProfile", "loss-exact-v1");
    if (negotiated) json_kv_bool(&writer, "negotiated", true);
    json_end_object(&writer);

    http_session_t session;
    http_session_init(&session, config->http);
    http_response_t response;
    int result = http_post_json(&session, "/api/packet-test/offer",
                                json_writer_string(&writer), CONTROL_BODY_LIMIT, &response);
    json_writer_free(&writer);
    char *answer = NULL;
    if (result != ERR_OK) {
        snprintf(error, error_len, "signaling request failed: %s", http_session_error(&session));
    } else if (response.status_code != 200) {
        snprintf(error, error_len, "signaling request returned HTTP %d", response.status_code);
    } else {
        json_value_t *root = json_parse(response.body ? response.body : "");
        const char *answer_sdp = root ? json_get_string(root, "sdp") : NULL;
        const char *type = root ? json_get_string(root, "type") : NULL;
        const char *id = root ? json_get_string(root, "testId") : NULL;
        if (!answer_sdp || !type || strcmp(type, "answer") != 0 || !id) {
            snprintf(error, error_len, "signaling response was incomplete");
        } else {
            snprintf(test_id, test_id_len, "%s", id);
            if (json_get_bool(root, "negotiated", false) != negotiated)
                snprintf(error, error_len, "server did not confirm packet channel mode");
            else
                answer = strdup(answer_sdp);
        }
        json_free(root);
    }
    http_response_free(&response);
    http_session_cleanup(&session);
    return answer;
}

static int parse_report(const char *body, packet_report_t *report)
{
    json_value_t *root = json_parse(body ? body : "");
    if (!root) return -1;
    memset(report, 0, sizeof(*report));
    report->ok = json_get_bool(root, "ok", false);
    report->protocol_version = json_get_int(root, "protocolVersion", 0);
    report->frame_size_bytes = json_get_int(root, "frameSizeBytes", 0);
    report->forward_received = json_get_int(root, "forwardReceived", -1);
    report->acknowledgements_sent = json_get_int(root, "acknowledgementsSent", -1);
    report->duplicate_frames = json_get_int(root, "duplicateFrames", -1);
    report->invalid_frames = json_get_int(root, "invalidFrames", -1);
    report->ack_buffered_bytes = json_get_int(root, "ackBufferedBytes", 0);
    report->ack_send_failures = json_get_int(root, "ackSendFailures", -1);
    json_free(root);
    return 0;
}

static int report_packet_test(const packet_loss_config_t *config, const char *test_id,
                              const char *path, int sent, int received, const rtt_stats_t *rtt,
                              double jitter, packet_report_t *report,
                              char *error, size_t error_len)
{
    json_writer_t writer;
    json_writer_init(&writer);
    json_start_object(&writer);
    json_kv_string(&writer, "testId", test_id);
    json_kv_int(&writer, "sent", sent);
    json_kv_int(&writer, "received", received);
    json_kv_string(&writer, "transportProtocol", path);
    json_key(&writer, "lossPercent");
    if (strcmp(path, "turn-tcp") == 0) json_null(&writer);
    else json_number(&writer, loss_percent(sent, received));
    json_kv_number(&writer, "rttMinMs", rtt->min);
    json_kv_number(&writer, "rttMedianMs", rtt->median);
    json_kv_number(&writer, "rttP90Ms", rtt->p90);
    json_kv_number(&writer, "jitterMs", jitter);
    json_end_object(&writer);

    http_session_t session;
    http_session_init(&session, config->http);
    http_response_t response;
    int result = http_post_json(&session, "/api/packet-test/report",
                                json_writer_string(&writer), CONTROL_BODY_LIMIT, &response);
    json_writer_free(&writer);
    if (result != ERR_OK) {
        snprintf(error, error_len, "packet report failed: %s", http_session_error(&session));
    } else if (response.status_code != 200) {
        snprintf(error, error_len, "packet report returned HTTP %d", response.status_code);
        result = ERR_HTTP;
    } else if (parse_report(response.body, report) != 0) {
        snprintf(error, error_len, "packet report response was incomplete");
        result = ERR_PARSE;
    }
    http_response_free(&response);
    http_session_cleanup(&session);
    return result;
}

static int validate_report(const packet_report_t *report, int sent, int received,
                           char *error, size_t error_len)
{
    if (!report->ok) {
        snprintf(error, error_len, "server rejected packet report");
        return -1;
    }
    if (report->protocol_version < NETSPEED_MEASUREMENT_PROTOCOL_VERSION ||
        report->frame_size_bytes != NETSPEED_PACKET_FRAME_SIZE ||
        report->forward_received < 0 || report->forward_received > sent ||
        report->acknowledgements_sent < 0 ||
        report->acknowledgements_sent > report->forward_received ||
        report->ack_buffered_bytes < 0 || report->ack_send_failures < 0 ||
        report->ack_send_failures > report->forward_received ||
        report->acknowledgements_sent + report->ack_send_failures != report->forward_received ||
        received < 0 || received > report->acknowledgements_sent ||
        report->duplicate_frames < 0 || report->invalid_frames < 0) {
        snprintf(error, error_len, "daemon packet counters were inconsistent");
        return -1;
    }
    return 0;
}

/* Only negotiation failure can select a different path. Once a probe
 * has been sent, loss belongs to that path, even if the channel fails. */
static bool packet_attempt(const packet_loss_config_t *config, packet_loss_result_t *result,
                           const turn_credentials_t *credentials, bool tcp,
                           char *error, size_t error_len)
{
    const bool relay = credentials != NULL;
    const int timeout = relay ? 6000 : 3000;
    const char *path = !relay ? "direct-udp" : tcp ? "turn-tcp" : "turn-udp";
    bool can_fallback = true;
    int actual_sent = 0;
    int send_failures = 0;
    int buffered = 0;
    const char *completion = "interrupted";
    const int count = tcp && PACKET_LOSS_COUNT > 8 ? 8 : PACKET_LOSS_COUNT;
    char test_id[96] = {0};
    int status;
    http_session_t escape_session;
    if (relay) http_session_init(&escape_session, config->http);
    char *ice_storage[MAX_ICE_SERVERS] = {0};
    const char *ice_servers[MAX_ICE_SERVERS] = {0};
    int ice_count = 0;
    for (int index = 0; relay && index < credentials->server_count; index++) {
        const char *uri_text = credentials->servers[index];
        bool reliable = strncasecmp(uri_text, "turns:", 6) == 0 || strstr(uri_text, "transport=tcp");
        if (tcp != reliable) continue;
        char *uri = credential_uri(&escape_session, uri_text,
                                   credentials->username, credentials->credential);
        if (uri) {
            ice_storage[ice_count] = uri;
            ice_servers[ice_count++] = uri;
        }
    }
    if (relay) http_session_cleanup(&escape_session);
    if (relay && ice_count == 0) {
        unavailable(result, "failed to construct TURN server URLs");
        return true;
    }

    rtc_state_t rtc;
    memset(&rtc, 0, sizeof(rtc));
    pthread_mutex_init(&rtc.mutex, NULL);
    rtc.wake = config->wake;
    rtc.pc = -1;
    rtc.dc = -1;
    rtcInitLogger(RTC_LOG_NONE, NULL);
    rtcConfiguration rtc_config;
    memset(&rtc_config, 0, sizeof(rtc_config));
    rtc_config.iceServers = ice_servers;
    rtc_config.iceServersCount = ice_count;
    rtc_config.iceTransportPolicy = relay ? RTC_TRANSPORT_POLICY_RELAY : RTC_TRANSPORT_POLICY_ALL;
    rtc_config.disableAutoNegotiation = true;
    rtc_config.maxMessageSize = 64 * 1024;
    rtc.pc = rtcCreatePeerConnection(&rtc_config);
    for (int index = 0; index < ice_count; index++) free(ice_storage[index]);
    if (rtc.pc < 0) {
        pthread_mutex_destroy(&rtc.mutex);
        unavailable(result, "failed to create libdatachannel peer connection");
        return true;
    }
    rtcSetUserPointer(rtc.pc, &rtc);
    rtcSetGatheringStateChangeCallback(rtc.pc, gathering_callback);
    rtcSetStateChangeCallback(rtc.pc, state_callback);

    rtcDataChannelInit channel_init;
    memset(&channel_init, 0, sizeof(channel_init));
    channel_init.reliability.unordered = true;
    channel_init.reliability.unreliable = true;
    channel_init.reliability.maxRetransmits = 0;
    if (!relay && config->server_negotiated) {
        channel_init.negotiated = true;
        channel_init.manualStream = true;
        channel_init.stream = 0;
    }
    rtc.dc = rtcCreateDataChannelEx(rtc.pc, "packet-loss", &channel_init);
    if (rtc.dc < 0) {
        rtcDeletePeerConnection(rtc.pc);
        pthread_mutex_destroy(&rtc.mutex);
        unavailable(result, "failed to create unreliable packet-loss data channel");
        return true;
    }
    rtcSetUserPointer(rtc.dc, &rtc);
    rtcSetOpenCallback(rtc.dc, open_callback);
    rtcSetClosedCallback(rtc.dc, closed_callback);
    rtcSetErrorCallback(rtc.dc, error_callback);
    rtcSetMessageCallback(rtc.dc, message_callback);
    rtcSetBufferedAmountLowCallback(rtc.dc, drained_callback);

    char reason[256] = {0};
    if (rtcSetLocalDescription(rtc.pc, "offer") < 0 ||
        !wait_flag(config, &rtc, &rtc.gathering_complete, timeout)) {
        snprintf(reason, sizeof(reason), "%s", "ICE gathering timeout");
        goto unavailable_cleanup;
    }
    char *offer = local_description(rtc.pc);
    if (!offer) {
        snprintf(reason, sizeof(reason), "%s", "failed to read local SDP offer");
        goto unavailable_cleanup;
    }
    if (relay && !offer_has_relay(offer)) {
        free(offer);
        snprintf(reason, sizeof(reason), "%s", tcp ? "No TURN/TCP candidate from this ICE backend" : "ICE gathering produced no TURN relay candidate");
        goto unavailable_cleanup;
    }
    char *answer = exchange_offer(config, offer, channel_init.negotiated, test_id,
                                  sizeof(test_id), error, error_len);
    free(offer);
    if (!answer) {
        can_fallback = false;
        snprintf(reason, sizeof(reason), "signaling failed: %s", error);
        goto unavailable_cleanup;
    }
    if (rtcSetRemoteDescription(rtc.pc, answer, "answer") < 0) {
        free(answer);
        snprintf(reason, sizeof(reason), "%s", "failed to apply remote SDP answer");
        goto unavailable_cleanup;
    }
    free(answer);
    if (!wait_flag(config, &rtc, &rtc.open, timeout)) {
        snprintf(reason, sizeof(reason), "%s", "ICE/data-channel connection timeout");
        goto unavailable_cleanup;
    }

    if (!selected_path(rtc.pc, relay)) {
        snprintf(reason, sizeof(reason), "%s", relay ? "selected ICE path is not a verified TURN relay" : "selected ICE path is not direct UDP");
        goto unavailable_cleanup;
    }

    can_fallback = false;
    rtcSetBufferedAmountLowThreshold(rtc.dc, PROBE_HIGH_WATER - 1);
    for (int index = 0; index < count; index++) {
        if (!wait_probe_slot(config, &rtc, actual_sent)) break;
        buffered = wait_send_buffer(config, &rtc);
        if (buffered < 0) break;
        if (buffered >= PROBE_HIGH_WATER) {
            completion = "backlog";
            break;
        }
        uint32_t sequence = (uint32_t)actual_sent;
        uint8_t frame[NETSPEED_PACKET_FRAME_SIZE];
        int64_t sent_wall = timing_now_ms();
        struct timespec sent_mono;
        timing_now(&sent_mono);
        packet_frame_encode_probe(frame, sequence, sent_wall);
        pthread_mutex_lock(&rtc.mutex);
        rtc.sent_monotonic[sequence] = sent_mono;
        rtc.sent_valid[sequence] = true;
        pthread_mutex_unlock(&rtc.mutex);
        if (rtcSendMessage(rtc.dc, (const char *)frame, NETSPEED_PACKET_FRAME_SIZE) < 0) {
            pthread_mutex_lock(&rtc.mutex);
            rtc.sent_valid[sequence] = false;
            pthread_mutex_unlock(&rtc.mutex);
            send_failures++;
            completion = "send-failed";
            break;
        }
        actual_sent++;
        if (config->progress) config->progress("packet-loss", actual_sent, count, 0);
    }
    rtcSetBufferedAmountLowThreshold(rtc.dc, 0);
    if (actual_sent == count) {
        completion = wait_replies(config, &rtc, actual_sent, tcp);
        buffered = rtcGetBufferedAmount(rtc.dc);
    }
    if (actual_sent != count || buffered < 0 || strcmp(completion, "interrupted") == 0) {
        snprintf(reason, sizeof(reason), "Packet test incomplete: %s", completion);
        goto unavailable_cleanup;
    }
    pthread_mutex_lock(&rtc.mutex);
    int ack_count = rtc.ack_count;
    size_t rtt_count = (size_t)rtc.rtt_count;
    double rtts[PACKET_LOSS_COUNT];
    memcpy(rtts, rtc.rtts, rtt_count * sizeof(*rtts));
    pthread_mutex_unlock(&rtc.mutex);
    if (ack_count == actual_sent) completion = "acknowledged";
    else if (buffered) completion = "backlog";
    rtt_stats_t rtt = {0};
    double jitter = 0;
    if (rtt_count > 0) {
        rtt.min = stats_percentile(rtts, rtt_count, 0);
        rtt.median = stats_percentile(rtts, rtt_count, 50);
        rtt.p90 = stats_percentile(rtts, rtt_count, 90);
        jitter = stats_jitter(rtts, rtt_count);
    }
    if (!selected_path(rtc.pc, relay)) {
        snprintf(reason, sizeof(reason), "%s", relay ? "TURN relay path lost during packet test" : "direct path lost during packet test");
        goto unavailable_cleanup;
    }
    packet_report_t report;
    status = report_packet_test(config, test_id, path, actual_sent, ack_count, &rtt, jitter,
                                &report, error, error_len);
    if (status != ERR_OK || validate_report(&report, actual_sent, ack_count, error, error_len) != 0) {
        snprintf(reason, sizeof(reason), "packet report failed: %s", error);
        goto unavailable_cleanup;
    }

    memset(result, 0, sizeof(*result));
    result->frame_size_bytes = NETSPEED_PACKET_FRAME_SIZE;
    snprintf(result->path, sizeof(result->path), "%s", path);
    result->sent = actual_sent;
    record_pacing(result, &rtc);
    result->received = ack_count;
    result->loss_percent = loss_percent(actual_sent, ack_count);
    result->transaction_loss_percent = result->loss_percent;
    result->forward_sent = actual_sent;
    result->forward_received = report.forward_received;
    result->forward_loss_percent = loss_percent(actual_sent, report.forward_received);
    result->forward_loss_available = true;
    result->acknowledgements_sent = report.acknowledgements_sent;
    result->acknowledgements_received = ack_count;
    result->reverse_acknowledgement_loss_percent = loss_percent(report.acknowledgements_sent, ack_count);
    result->reverse_loss_available = report.acknowledgements_sent > 0;
    result->duplicate_frames = report.duplicate_frames;
    result->invalid_frames = report.invalid_frames;
    result->ack_send_failures = report.ack_send_failures;
    result->rtt_stats_ms = rtt;
    result->jitter_ms = jitter;
    snprintf(result->test_id, sizeof(result->test_id), "%s", test_id);
    result->buffered_bytes = buffered;
    result->ack_buffered_bytes = report.ack_buffered_bytes;
    if (report.ack_send_failures) completion = "ack-send-failed";
    else if (report.ack_buffered_bytes && ack_count < report.acknowledgements_sent)
        completion = "backlog";
    snprintf(result->completion, sizeof(result->completion), "%s", completion);
    if (tcp || (strcmp(completion, "acknowledged") && strcmp(completion, "quiet"))) {
        result->unavailable = true;
        result->reverse_loss_available = result->forward_loss_available = false;
        if (tcp) {
            snprintf(result->connectivity, sizeof(result->connectivity), "%s",
                     ack_count ? "verified" : "unverified");
            snprintf(result->reason, sizeof(result->reason),
                     "TURN/TCP connectivity %s (%d/%d replies). TCP can mask packet loss.",
                     result->connectivity, ack_count, actual_sent);
        } else {
            snprintf(result->reason, sizeof(result->reason), "Packet test incomplete: %s", completion);
        }
    }

    rtcClose(rtc.dc);
    rtcDeleteDataChannel(rtc.dc);
    rtcClosePeerConnection(rtc.pc);
    rtcDeletePeerConnection(rtc.pc);
    pthread_mutex_destroy(&rtc.mutex);
    return false;

unavailable_cleanup:
    if (test_id[0]) cancel_test(config, test_id);
    unavailable(result, reason[0] ? reason : "packet-loss test unavailable");
    if (!can_fallback && (actual_sent || send_failures || buffered > 0)) {
        result->buffered_bytes = buffered > 0 ? buffered : 0;
        result->send_failures = send_failures;
        snprintf(result->completion, sizeof(result->completion), "%s", completion);
        if (tcp) snprintf(result->connectivity, sizeof(result->connectivity), "unverified");
        snprintf(result->path, sizeof(result->path), "%s", path);
        result->forward_sent = result->sent = actual_sent;
        record_pacing(result, &rtc);
        pthread_mutex_lock(&rtc.mutex);
        result->acknowledgements_received = result->received = rtc.ack_count;
        pthread_mutex_unlock(&rtc.mutex);
    }
    if (rtc.dc >= 0) {
        rtcClose(rtc.dc);
        rtcDeleteDataChannel(rtc.dc);
    }
    if (rtc.pc >= 0) {
        rtcClosePeerConnection(rtc.pc);
        rtcDeletePeerConnection(rtc.pc);
    }
    pthread_mutex_destroy(&rtc.mutex);
    return can_fallback;
}

int packet_loss_run(const packet_loss_config_t *config, packet_loss_result_t *result,
                    char *error, size_t error_len)
{
    memset(result, 0, sizeof(*result));
    result->frame_size_bytes = NETSPEED_PACKET_FRAME_SIZE;
    if (config->server_frame_version < NETSPEED_PACKET_FRAME_VERSION) {
        unavailable(result, "server does not support exact-size packet-loss frames v1");
        return ERR_OK;
    }
    if (!config->wake || config->wake->read_fd < 0) {
        unavailable(result, "missing packet-test notification pipe");
        return ERR_OK;
    }
#if defined(RTC_VERSION_MAJOR) && (RTC_VERSION_MAJOR > 0 || RTC_VERSION_MINOR >= 24)
    /* A busy DTLS receive task and another waiting on its mutex can
     * occupy both default workers, starving SCTP receive and flush. */
    if (sysconf(_SC_NPROCESSORS_ONLN) < 4) rtcSetThreadPoolSize(4);
#endif
    if (!packet_attempt(config, result, NULL, false, error, error_len) ||
        config->no_turn || config_canceled(config)) return ERR_OK;
    char direct_error[256];
    snprintf(direct_error, sizeof(direct_error), "direct UDP: %.230s", result->reason);
    turn_credentials_t credentials;
    int status = fetch_turn_credentials(config, &credentials, error, error_len);
    if (status != ERR_OK) {
        unavailable(result, error);
        return ERR_OK;
    }
    if (!has_turn_server(&credentials)) {
        unavailable(result, "TURN relay is not configured");
        return ERR_OK;
    }

    if (packet_attempt(config, result, &credentials, false, error, error_len) &&
        !config_canceled(config)) {
        /* libnice can use TCP. libjuice builds reject that URL and
         * leave the test unavailable instead of labeling TCP as UDP. */
        if (credentials.tcp_fallback[0]) {
            credentials.server_count = 1;
            memcpy(credentials.servers[0], credentials.tcp_fallback, MAX_ICE_SERVER_LEN);
        }
        for (int i = 0; i < credentials.server_count; i++) {
            if (strstr(credentials.servers[i], "transport=tcp") ||
                strncasecmp(credentials.servers[i], "turns:", 6) == 0) {
                packet_attempt(config, result, &credentials, true, error, error_len);
                break;
            }
        }
    }
    snprintf(result->fallback_reason, sizeof(result->fallback_reason), "%s", direct_error);
    return ERR_OK;
}
#endif
