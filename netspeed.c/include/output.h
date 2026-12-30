/* output.h - Terminal and machine-readable C client output. */
#ifndef NETSPEED_OUTPUT_H
#define NETSPEED_OUTPUT_H

#include "types.h"

#include <stdbool.h>

typedef struct {
    bool quiet;
    bool verbose;
    bool json_mode;
    bool text_mode;
    bool no_spinner;
} output_t;

void output_init(output_t *output, const config_t *config);
void output_progress(const output_t *output, const char *stage,
                     int current, int total, double value);
void output_results(const results_t *results);
void output_json(const results_t *results);
void output_csv(const results_t *results);
void output_quiet(const results_t *results);
void output_error(const output_t *output, const char *message);
void output_stage(report_stage_t stage, const results_t *results, const config_t *config);

#endif
