#include "report.h"
#include "json.h"
#include "stats.h"

#include <inttypes.h>
#include <string.h>

void report_text(FILE *stream, const char *value)
{
    while (value && *value) {
        unsigned char c = *value;
        if (c < 0x80) {
            fputc(c < 32 || c == 127 ? ' ' : c, stream);
            value++;
        } else {
            char escaped[13];
            value += json_escape_scalar(value, escaped);
            if (!strcmp(escaped, "\\u2013") || !strcmp(escaped, "\\u2014"))
                fputc('-', stream);
            else
                fputs(escaped, stream);
        }
    }
}

void report_field(const char *name, const char *value)
{
    if (!value || !*value) return;
    printf(FIELD, name);
    report_text(stdout, value);
    putchar('\n');
}

void report_header(const char *provider, const char *contract, const char *server,
                   const char *started)
{
    report_field("NetSpeed", NETSPEED_VERSION);
    report_field("Provider", provider);
    report_field("Contract", contract);
    report_field("Server", server);
    report_field("Started", started);
}

void report_duration(double duration_ms)
{
    printf(FIELD "%.3f s\n", "Duration", duration_ms / 1000.0);
}

typedef struct {
    double min, mean, max;
} range_t;

static range_t range(const double *v, size_t n)
{
    range_t result = {v[0], 0, v[0]};
    for (size_t i = 0; i < n; i++) {
        result.mean += v[i];
        if (v[i] < result.min) result.min = v[i];
        if (v[i] > result.max) result.max = v[i];
    }
    result.mean /= n;
    return result;
}

void report_average(const char *label, const double *rates, size_t count)
{
    if (!count) return;
    range_t r = range(rates, count);
    printf(FIELD "%.2f Mbps  n=%zu  min=%.2f  max=%.2f\n", label, r.mean, count, r.min, r.max);
}

void report_rate(const char *label, double mbps, const double *rates, size_t count)
{
    if (!count) {
        report_field(label, "N/A");
        return;
    }
    printf(FIELD "%.2f Mbps  n=%zu", label, mbps, count);
    if (count > 1) {
        range_t r = range(rates, count);
        printf("  min=%.2f  avg=%.2f  max=%.2f", r.min, r.mean, r.max);
    }
    putchar('\n');
}

void report_total(const char *label, double ms, size_t requests, uint64_t bytes)
{
    if (ms > 0)
        printf(FIELD "%.3f s  requests=%zu  bytes=%" PRIu64 "\n", label, ms / 1000, requests, bytes);
}

void report_window(const char *name, int index, double mbps, double ms,
                   int flows, size_t requests, uint64_t bytes, uint64_t request_bytes)
{
    char label[32];
    snprintf(label, sizeof(label), "%s window %d", name, index);
    printf(FIELD "%.2f Mbps  %.0f ms  flows=%d  requests=%zu  bytes=%" PRIu64
           "  request_bytes=%" PRIu64 "\n", label, mbps, ms, flows, requests, bytes, request_bytes);
}

void report_rtt(const char *label, double summary, const double *values, size_t count)
{
    if (!count) {
        report_field(label, "N/A");
        return;
    }
    range_t r = range(values, count);
    printf(FIELD "%.3f ms  n=%zu  min=%.3f  avg=%.3f  max=%.3f",
           label, summary, count, r.min, r.mean, r.max);
    printf("  median=%.3f  p90=%.3f\n", stats_percentile(values, count, 50),
           stats_percentile(values, count, 90));
}

void report_latency_change(const char *label, double idle, double loaded)
{
    if (idle > 0 && loaded > 0)
        printf(FIELD "%+.3f ms\n", label, loaded - idle);
}

void report_loss(const char *label, bool available, double percent, int sent, int received)
{
    if (!available || sent <= 0) {
        report_field(label, "N/A");
        return;
    }
    printf(FIELD "%.2f %%  sent=%d  received=%d  lost=%d\n",
           label, percent, sent, received, sent - received);
}
