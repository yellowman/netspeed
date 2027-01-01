/* Plain text uses an 18-column label, two spaces, then the reading.
 * Numeric results come first. Additional fields use short, named units. */
#include "output.h"
#include "progress.h"
#include "json.h"
#include "report.h"
#include "stats.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

void output_init(output_t *out, const config_t *config)
{
    *out = (output_t){.quiet = config->quiet, .verbose = config->verbose,
                      .json_mode = config->json_output, .no_spinner = config->no_spinner,
                      .text_mode = !config->quiet && !config->json_output && !config->csv_output};
}

void output_progress(const output_t *out, const char *stage,
                     int current, int total, double value)
{
    if (out->quiet || total <= 0) return;
    const char *unit = strstr(stage, "latency") ? "ms" :
                       (strstr(stage, "download") || strstr(stage, "upload")) ? "Mbps" : NULL;
    if (unit && value > 0)
        fprintf(stderr, FIELD "%d/%d  %.2f %s\n", stage, current, total, value, unit);
    else
        fprintf(stderr, FIELD "%d/%d\n", stage, current, total);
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
    report_rtt(label, summary, kept, n);
}

static void rate(const results_t *r, const char *label, const char *direction,
                 const char *profile, double summary)
{
    double values[MAX_SAMPLES];
    size_t n = 0;
    for (int i = 0; i < r->throughput_count; i++) {
        const throughput_sample_t *s = &r->throughput_samples[i];
        if (strcmp(s->direction, direction) || strcmp(s->profile, profile)) continue;
        values[n++] = s->mbps;
    }
    if (!strcmp(profile, "window"))
        report_rate(label, summary, values, n);
    else
        report_average(label, values, n);
}

static void transfer_totals(const results_t *r, const char *direction, const char *label)
{
    uint64_t bytes = 0;
    double ms = 0;
    size_t requests = 0;
    for (int i = 0; i < r->throughput_count; i++) {
        const throughput_sample_t *t = &r->throughput_samples[i];
        if (strcmp(t->direction, direction) || strcmp(t->sample_kind, "window")) continue;
        bytes += t->size_bytes;
        ms += t->duration_ms;
        requests += t->request_count;
    }
    report_total(label, ms, requests, bytes);
}

static void probe_details(const results_t *r)
{
    if (!r->latency_count) return;
    int reused = 0, websocket = 0;
    const latency_sample_t *last = &r->latency_samples[r->latency_count - 1];
    for (int i = 0; i < r->latency_count; i++) {
        const latency_sample_t *probe = &r->latency_samples[i];
        reused += probe->connection_reused;
        websocket += !strcmp(probe->probe_transport, "websocket");
    }
    report_field("Latency transport", last->probe_transport);
    report_field("Probe path", last->probe_path);
    report_field("Probe timing", last->timing_source);
    report_field("Fallback reason", last->probe_fallback_reason);
    printf(FIELD "%d  reused=%d  websocket=%d  http=%d\n", "RTT probes",
           r->latency_count, reused, websocket, r->latency_count - websocket);
}

static void metadata(const results_t *r)
{
    report_field("Server name", r->meta.hostname);
    report_field("Server site", r->meta.colo);
    report_field("Client IP", r->meta.client_ip);
    report_field("GeoIP source", r->meta.geoip_lookup_ip);
    report_field("Network", r->meta.as_organization);
    report_field("City", r->meta.city);
    report_field("Region", r->meta.region);
    report_field("Country", r->meta.country);
    report_field("Time zone", r->meta.timezone);
    if (r->meta.asn > 0) printf(FIELD "AS%d\n", "ASN", r->meta.asn);
    if (r->meta.max_transfer_bytes > 0)
        printf(FIELD "%lld bytes\n", "Transfer limit", (long long)r->meta.max_transfer_bytes);
    if (r->meta.max_concurrent_transfers_per_client > 0)
        printf(FIELD "%d per client\n", "Transfer slots", r->meta.max_concurrent_transfers_per_client);
    report_field("HTTP", r->meta.http_protocol);
    if (r->meta.measurement_selection_present) {
        const measurement_selection_t *m = &r->meta.measurement_selection;
        printf(FIELD "%s  %s  chunk=%d  flush=%s\n", "Download mode",
               m->download_payload, m->download_framing, m->download_chunk_bytes,
               m->download_flush ? "on" : "off");
    }
    report_field("Rate statistic", "p90 of verified windows");
    report_field("RTT statistic", "idle median, loaded p90");
    putchar('\n');
}

static void probes(const results_t *r, const char *condition)
{
    for (int i = 0; i < r->latency_count; i++) {
        const latency_sample_t *s = &r->latency_samples[i];
        if (strcmp(s->condition, condition)) continue;
        printf(FIELD "%s  %.3f ms  %s  reused=%s  overlap=%s\n", "RTT probe",
               s->condition, s->rtt_ms, s->probe_transport, s->connection_reused ? "yes" : "no",
               s->load_overlapped ? "yes" : "no");
    }
}

static void baseline(const results_t *r, const throughput_sample_t *last, bool verbose)
{
    char label[40];
    snprintf(label, sizeof(label), "%s %s",
             !strcmp(last->direction, "download") ? "Download" : "Upload", last->profile);
    rate(r, label, last->direction, last->profile, 0);
    if (!verbose) return;
    for (int i = 0; i < r->throughput_count; i++) {
        const throughput_sample_t *s = &r->throughput_samples[i];
        if (strcmp(s->direction, last->direction) || strcmp(s->profile, last->profile)) continue;
        printf(FIELD "%s  %s  run=%d  %.2f Mbps  %.3f ms  bytes=%lld\n", "Baseline",
               s->direction, s->profile, s->run_index + 1, s->mbps, s->duration_ms,
               (long long)s->size_bytes);
    }
}

void output_stage(report_stage_t stage, const results_t *r, const config_t *config)
{
    const summary_t *s = &r->summary;
    const char *next = "metadata";
    ns_progress_pause();
    switch (stage) {
    case REPORT_START:
        report_header("netspeed", "netspeed-verified-v2", r->server_url, r->start_time_rfc3339);
        break;
    case REPORT_META:
        metadata(r);
        next = "idle latency";
        break;
    case REPORT_IDLE:
        latency(r, "Idle RTT", "unloaded", s->latency_unloaded_ms);
        if (s->latency_unloaded_ms > 0) printf(FIELD "%.3f ms\n", "Jitter", s->jitter_ms);
        else report_field("Jitter", "N/A");
        if (config->verbose) probes(r, "unloaded");
        putchar('\n');
        next = config->upload_only ? "upload" : "download";
        break;
    case REPORT_BASELINE:
    case REPORT_WINDOW: {
        const throughput_sample_t *w = &r->throughput_samples[r->throughput_count - 1];
        next = w->direction;
        if (stage == REPORT_BASELINE)
            baseline(r, w, config->verbose);
        else
            report_window(!strcmp(w->direction, "download") ? "Download" : "Upload",
                          w->window_index + 1, w->mbps, w->duration_ms, w->concurrency,
                          w->request_count, w->size_bytes, w->chunk_bytes);
        break;
    }
    case REPORT_DOWNLOAD:
        rate(r, "Download", "download", "window", s->download_mbps);
        latency(r, "Download RTT", "download", s->latency_download_ms);
        report_latency_change("Download delay", s->latency_unloaded_ms, s->latency_download_ms);
        transfer_totals(r, "download", "Download total");
        if (config->verbose) probes(r, "download");
        putchar('\n');
        next = config->download_only ? "finishing" : "upload";
        break;
    case REPORT_UPLOAD:
        rate(r, "Upload", "upload", "window", s->upload_mbps);
        latency(r, "Upload RTT", "upload", s->latency_upload_ms);
        report_latency_change("Upload delay", s->latency_unloaded_ms, s->latency_upload_ms);
        transfer_totals(r, "upload", "Upload total");
        if (!config->download_only) report_field("Upload evidence", "server receipt");
        if (config->verbose) probes(r, "upload");
        putchar('\n');
        probe_details(r);
        putchar('\n');
        next = config->skip_packet_loss ? "finishing" : "packet path";
        break;
    }
    ns_progress_resume(next);
}

void output_results(const results_t *r)
{
    const test_confidence_t *c = &r->test_confidence;
    const packet_loss_result_t *p = &r->packet_loss;
    report_field("Packet topology", "server-peer");
    if (p->path[0]) report_field("Packet path", p->path);
    if (!r->packet_loss_present || p->unavailable) {
        report_field("Packet loss", "N/A");
        report_field("Packet test", !r->packet_loss_present ? "Skipped" : p->reason);
    } else {
        report_loss("Packet loss", true, p->transaction_loss_percent, p->sent, p->received);
        report_loss("Forward loss", p->forward_loss_available, p->forward_loss_percent,
             p->forward_sent, p->forward_received);
        report_loss("Reverse ACK loss", p->reverse_loss_available, p->reverse_acknowledgement_loss_percent,
             p->acknowledgements_sent, p->acknowledgements_received);
        if (p->received > 0)
            printf(FIELD "%.3f ms  min=%.3f  p90=%.3f  jitter=%.3f\n", "Packet RTT",
                   p->rtt_stats_ms.median, p->rtt_stats_ms.min, p->rtt_stats_ms.p90, p->jitter_ms);
        else
            report_field("Packet RTT", "N/A");
        printf(FIELD "%d bytes  duplicates=%d  invalid=%d  ack_errors=%d\n", "Packet frame",
               p->frame_size_bytes, p->duplicate_frames, p->invalid_frames, p->ack_send_failures);
    }
    putchar('\n');
    report_field("Video streaming", r->quality.video_streaming);
    report_field("Online gaming", r->quality.gaming);
    report_field("Video chat", r->quality.video_chatting);
    printf(FIELD "%d/100  %s\n", "Confidence", c->overall_score, c->overall);
    printf(FIELD "down=%.1f%%  up=%.1f%%  idle=%.1f%%\n", "Variation",
           c->variability.download, c->variability.upload, c->variability.latency);
    printf(FIELD "down=%d  up=%d\n", "Overlapping RTTs",
           c->loaded_overlap.download_accepted, c->loaded_overlap.upload_accepted);
    for (int i = 0; i < c->warning_count; i++) {
        if ((!r->packet_loss_present || p->unavailable) &&
            !strcmp(c->warnings[i], "Directional packet-loss test incomplete")) continue;
        report_field("Warning", c->warnings[i]);
    }
    report_duration(r->end_time - r->start_time);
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
    printf("%s,", results->start_time_rfc3339);
    report_text(stdout, results->meta.hostname);
    printf(",%.1f,%.1f,%.1f,%.1f,",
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
    fputs("Error: ", stderr);
    report_text(stderr, message ? message : "unknown error");
    putc('\n', stderr);
}
