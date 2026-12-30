#ifndef NETSPEED_PROGRESS_H
#define NETSPEED_PROGRESS_H

#include "output.h"

/* One writer per CLI invocation. Stop after all producers have joined. */
bool ns_progress_start(output_t *output);
void ns_progress_update(const char *stage, int current, int total, double value);
void ns_progress_stop(void);

#endif
