#ifndef NETSPEED_PROGRESS_H
#define NETSPEED_PROGRESS_H

#include "output.h"

int64_t ns_upload_preview_bytes(int64_t previous, int64_t verified,
                                const throughput_sample_t *sample, int workers);

/* Previous windows belong to the current direction, oldest first. */
double ns_live_mbps(const throughput_sample_t *previous, int count,
                    double elapsed_ms, uint64_t bytes);

/* One writer per CLI invocation. Stop after all producers have joined. */
bool ns_progress_start(output_t *output, const char *stage);
void ns_progress_pause(void);
void ns_progress_resume(const char *stage);
void ns_progress_update(const char *stage, int current, int total, double value);
void ns_progress_stop(void);

#endif
