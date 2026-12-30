/* Plain-text report shared by both measurement contracts. */
#ifndef NETSPEED_REPORT_H
#define NETSPEED_REPORT_H

#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>

#define FIELD "%-18s  "

void report_text(FILE *stream, const char *value);
void report_field(const char *name, const char *value);
void report_header(const char *provider, const char *contract, const char *server,
                   const char *started);
void report_duration(double duration_ms);
void report_average(const char *label, const double *rates, size_t count);
void report_rate(const char *label, double mbps, const double *rates, size_t count);
void report_total(const char *label, double ms, size_t requests, uint64_t bytes);
void report_window(const char *name, int index, double mbps, double ms,
                   int flows, size_t requests, uint64_t bytes, uint64_t request_bytes);
void report_rtt(const char *label, double summary, const double *values, size_t count);
void report_latency_change(const char *label, double idle, double loaded);
void report_loss(const char *label, bool available, double percent, int sent, int received);
#endif
