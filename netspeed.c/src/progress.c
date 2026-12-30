#include "progress.h"

#include <pthread.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <unistd.h>

/* Keep a single pending reading even if the terminal is much slower than
 * the network. The writer releases the mutex before any formatting or I/O. */
typedef struct {
    const char *stage;
    int current;
    int total;
    double value;
} reading_t;

static pthread_t writer;
static pthread_mutex_t mutex = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t wake = PTHREAD_COND_INITIALIZER;
static reading_t pending;
static bool stopping;

static void *progress_writer(void *opaque)
{
    output_t *output = opaque;
    pthread_mutex_lock(&mutex);
    for (;;) {
        while (!pending.stage && !stopping) pthread_cond_wait(&wake, &mutex);
        if (!pending.stage) break;
        reading_t r = pending;
        pending.stage = NULL;
        pthread_mutex_unlock(&mutex);
        output_progress(output, r.stage, r.current, r.total, r.value);
        pthread_mutex_lock(&mutex);
    }
    pthread_mutex_unlock(&mutex);
    return NULL;
}

bool ns_progress_start(output_t *output)
{
    const char *env = getenv("NETSPEED_PROGRESS");
    bool enabled = env && *env
        ? strcmp(env, "0") && strcasecmp(env, "false") && strcasecmp(env, "no")
        : output->verbose || isatty(STDERR_FILENO);
    if (!enabled || output->quiet) return false;
    stopping = false;
    return pthread_create(&writer, NULL, progress_writer, output) == 0;
}

void ns_progress_update(const char *stage, int current, int total, double value)
{
    if (strcmp(stage, "packet-loss") == 0 && total > 100 &&
        current != total && current % (total / 100) != 0) return;
    pthread_mutex_lock(&mutex);
    /* Stage names in the CLI are string literals. */
    pending = (reading_t){stage, current, total, value};
    pthread_cond_signal(&wake);
    pthread_mutex_unlock(&mutex);
}

void ns_progress_stop(void)
{
    pthread_mutex_lock(&mutex);
    stopping = true;
    pthread_cond_signal(&wake);
    pthread_mutex_unlock(&mutex);
    pthread_join(writer, NULL);
}
