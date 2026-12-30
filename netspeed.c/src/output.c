/* Plain text uses an 18-column label, two spaces, then the reading.
 * Numeric results come first. Additional fields use short, named units. */
#include "output.h"
#include "json.h"
#include "stats.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define FIELD "%-18s  "

void output_init(output_t *out, const config_t *config)
{
    *out = (output_t){.quiet = config->quiet, .verbose = config->verbose,
                      .json_mode = config->json_output};
}

static void text_field(const char *name, const char *value)
{
    if (!value || !*value) return;
    printf(FIELD, name);
    for (const unsigned char *p = (const unsigned char *)value; *p; p++) {
        putchar(*p < 32 || *p == 127 ? ' ' : *p);
    }
    putchar('\n');
}

void output_progress(const output_t *out, const char *stage,
                     int current, int total, double value)
{
    if (out->quiet || total <= 0) return;
    const char *unit = strstr(stage, "latency") ? "ms" :
                       (strstr(stage, "download") || strstr(stage, "upload")) ? "Mbps" : NULL;
    if (unit)
        fprintf(stderr, FIELD "%d/%d  %.2f %s\n", stage, current, total, value, unit);
    else
        fprintf(stderr, FIELD "%d/%d\n", stage, current, total);
}

static void distribution(const double *v, size_t n, bool show_average)
{
    double sum = 0, min = v[0], max = v[0];
    for (size_t i = 0; i < n; i++) {
        sum += v[i];
        if (v[i] < min) min = v[i];
        if (v[i] > max) max = v[i];
    }
    printf("  n=%zu", n);
    if (n > 1) {
        printf("  min=%.2f", min);
        if (show_average) printf("  avg=%.2f", sum / n);
        printf("  max=%.2f", max);
    }
    putchar('\n');
}

static void latency(const results_t *r, const char *label, const char *condition,
                    double summary)
{
    double samples[MAX_SAMPLES], kept[MAX_SAMPLES];
    size_t n = 0;
    bool idle = !strcmp(condition, "unloaded");
    for (int i = 0; i < r->latency_count; i++) {
        const latency_sample_t *s = &r->latency_samples[i];
        if (!strcmp(s->condition, condition) && (idle || s->load_overlapped))
            samples[n++] = s->rtt_ms;
    }
    n = stats_prepare_latency(samples, n, idle ? 2 : 0, kept, MAX_SAMPLES);
    if (!n) {
        text_field(label, "N/A");
        return;
    }
    printf(FIELD "%.3f ms", label, summary);
    distribution(kept, n, true);
}

static void rate(const results_t *r, const char *label, const char *direction,
                 const char *profile, double summary)
{
    double values[MAX_SAMPLES];
    size_t n = 0;
    double sum = 0;
    for (int i = 0; i < r->throughput_count; i++) {
        const throughput_sample_t *s = &r->throughput_samples[i];
        if (strcmp(s->direction, direction) || strcmp(s->profile, profile)) continue;
        values[n++] = s->mbps;
        sum += s->mbps;
    }
    if (n) {
        printf(FIELD "%.2f Mbps", label, summary > 0 ? summary : sum / n);
        distribution(values, n, summary > 0);
    } else if (!strcmp(profile, "window")) {
        text_field(label, "N/A");
    }
}

static void loss(const char *name, bool available, double percent, int sent, int received)
{
    if (!available || sent <= 0) {
        text_field(name, "N/A");
        return;
    }
    printf(FIELD "%.2f %%  sent=%d  received=%d\n", name, percent, sent, received);
}

void output_results(const results_t *r)
{
    const summary_t *s = &r->summary;
    const test_confidence_t *c = &r->test_confidence;
    const packet_loss_result_t *p = &r->packet_loss;
    text_field("NetSpeed", NETSPEED_VERSION);
    text_field("Server", r->server_url);
    text_field("Client IP", r->meta.client_ip);
    text_field("GeoIP source", r->meta.geoip_lookup_ip);
    text_field("Network", r->meta.as_organization);
    text_field("City", r->meta.city);
    text_field("Region", r->meta.region);
    if (r->meta.asn > 0) printf(FIELD "AS%d\n", "ASN", r->meta.asn);
    text_field("Started", r->start_time_rfc3339);
    printf(FIELD "%.3f s\n", "Duration", (r->end_time - r->start_time) / 1000.0);
    text_field("HTTP", r->meta.http_protocol);
    if (r->meta.measurement_selection_present) {
        const measurement_selection_t *m = &r->meta.measurement_selection;
        printf(FIELD "%s  %s  chunk=%d  flush=%s\n", "Download mode",
               m->download_payload, m->download_framing, m->download_chunk_bytes,
               m->download_flush ? "on" : "off");
    }
    if (r->latency_count) {
        const latency_sample_t *last = &r->latency_samples[r->latency_count - 1];
        text_field("Latency transport", last->probe_transport);
        text_field("Fallback reason", last->probe_fallback_reason);
    }

    putchar('\n');
    rate(r, "Download", "download", "window", s->download_mbps);
    rate(r, "Upload", "upload", "window", s->upload_mbps);
    latency(r, "Idle RTT", "unloaded", s->latency_unloaded_ms);
    latency(r, "Download RTT", "download", s->latency_download_ms);
    latency(r, "Upload RTT", "upload", s->latency_upload_ms);
    printf(FIELD "%.3f ms\n", "Jitter", s->jitter_ms);

    putchar('\n');
    rate(r, "Download 100kB", "download", "100kB", 0);
    rate(r, "Download 1MB", "download", "1MB", 0);
    rate(r, "Upload 100kB", "upload", "100kB", 0);
    rate(r, "Upload 1MB", "upload", "1MB", 0);
    for (int i = 0; i < r->throughput_count; i++) {
        const throughput_sample_t *w = &r->throughput_samples[i];
        if (strcmp(w->sample_kind, "window")) continue;
        char label[32];
        snprintf(label, sizeof(label), "%s window %d",
                 !strcmp(w->direction, "download") ? "Download" : "Upload", w->window_index + 1);
        printf(FIELD "%.2f Mbps  %.0f ms  flows=%d  requests=%d  bytes=%lld\n",
               label, w->mbps, w->duration_ms, w->concurrency, w->request_count, (long long)w->size_bytes);
    }

    putchar('\n');
    if (!r->packet_loss_present || p->unavailable) {
        text_field("Packet loss", "N/A");
        text_field("Packet test", !r->packet_loss_present ? "Skipped" : p->reason);
    } else {
        loss("Packet loss", true, p->transaction_loss_percent, p->sent, p->received);
        loss("Forward loss", p->forward_loss_available, p->forward_loss_percent,
             p->forward_sent, p->forward_received);
        loss("Reverse ACK loss", p->reverse_loss_available, p->reverse_acknowledgement_loss_percent,
             p->acknowledgements_sent, p->acknowledgements_received);
        printf(FIELD "%.3f ms  min=%.3f  p90=%.3f  jitter=%.3f\n", "Packet RTT",
               p->rtt_stats_ms.median, p->rtt_stats_ms.min, p->rtt_stats_ms.p90, p->jitter_ms);
        printf(FIELD "%d bytes  duplicates=%d  invalid=%d  ack_errors=%d\n", "Packet frame",
               p->frame_size_bytes, p->duplicate_frames, p->invalid_frames, p->ack_send_failures);
    }
    putchar('\n');
    text_field("Video streaming", r->quality.video_streaming);
    text_field("Online gaming", r->quality.gaming);
    text_field("Video chat", r->quality.video_chatting);
    printf(FIELD "%d/100  %s\n", "Confidence", c->overall_score, c->overall);
    printf(FIELD "down=%.1f%%  up=%.1f%%  idle=%.1f%%\n", "Variation",
           c->variability.download, c->variability.upload, c->variability.latency);
    printf(FIELD "down=%d  up=%d\n", "Overlapping RTTs",
           c->loaded_overlap.download_accepted, c->loaded_overlap.upload_accepted);
    for (int i = 0; i < c->warning_count; i++) text_field("Warning", c->warnings[i]);
}

void output_verbose(const output_t *out, const results_t *r)
{
    if (!out->verbose) return;
    putchar('\n');
    for (int i = 0; i < r->throughput_count; i++) {
        const throughput_sample_t *s = &r->throughput_samples[i];
        if (!strcmp(s->sample_kind, "window")) continue;
        printf(FIELD "%s  %s  run=%d  %.2f Mbps  %.3f ms  bytes=%lld\n", "Baseline",
               s->direction, s->profile, s->run_index + 1, s->mbps, s->duration_ms,
               (long long)s->size_bytes);
    }
    for (int i = 0; i < r->latency_count; i++) {
        const latency_sample_t *s = &r->latency_samples[i];
        printf(FIELD "%s  %.3f ms  %s  reused=%s  overlap=%s\n", "RTT probe",
               s->condition, s->rtt_ms, s->probe_transport, s->connection_reused ? "yes" : "no",
               s->load_overlapped ? "yes" : "no");
    }
}

void output_json(const results_t *results)
{
    char *encoded = results_to_json(results);
    if (!encoded) {
        fprintf(stderr, "{\"error\":\"failed to encode results\"}\n");
        return;
    }
    printf("%s\n", encoded);
    free(encoded);
}

void output_csv(const results_t *results)
{
    printf("timestamp,server,download_mbps,upload_mbps,latency_ms,jitter_ms,packet_loss_pct\n");
    printf("%s,%s,%.1f,%.1f,%.1f,%.1f,",
           results->start_time_rfc3339, results->meta.hostname,
           results->summary.download_mbps, results->summary.upload_mbps,
           results->summary.latency_unloaded_ms, results->summary.jitter_ms);
    if (results->summary.packet_loss_available) printf("%.2f", results->summary.packet_loss_percent);
    printf("\n");
}

void output_quiet(const results_t *results)
{
    printf("%.1f  %.1f  %.1f  ", results->summary.download_mbps,
           results->summary.upload_mbps, results->summary.latency_unloaded_ms);
    if (results->summary.packet_loss_available) printf("%.2f", results->summary.packet_loss_percent);
    else printf("N/A");
    printf("\n");
}

void output_error(const output_t *output, const char *message)
{
    if (output->json_mode) {
        json_writer_t writer;
        json_writer_init(&writer);
        json_start_object(&writer);
        json_kv_string(&writer, "error", message ? message : "unknown error");
        json_end_object(&writer);
        fprintf(stderr, "%s\n", json_writer_string(&writer));
        json_writer_free(&writer);
        return;
    }
    fprintf(stderr, "Error: %s\n", message ? message : "unknown error");
}
