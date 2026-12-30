#define _POSIX_C_SOURCE 200809L
#include "progress.h"
#include "timing.h"

#include <math.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <time.h>
#include <unistd.h>

/* Producers only replace the latest reading. The writer never holds the
 * queue mutex while formatting or waiting for the terminal. */
typedef struct {
    const char *stage;
    int current;
    int total;
    double value;
} reading_t;

static pthread_t writer;
static pthread_mutex_t mutex = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t wake = PTHREAD_COND_INITIALIZER;
static reading_t latest, spinner;
static bool active, spin, lines, pending, paused, idle, stopping;

/* A newer receipt can already include bytes from older pending replies. */
int64_t ns_upload_preview_bytes(int64_t previous, int64_t verified,
                                const throughput_sample_t *sample, int workers)
{
    int64_t snapshot = sample->window_read_bytes;
    if (snapshot < sample->size_bytes ||
        snapshot - verified > (workers - 1) * sample->size_bytes)
        return previous;
    int64_t total = snapshot > verified ? snapshot : verified;
    return total > previous ? total : previous;
}

/* Each preview already contains the entire current window. Fill up to
 * two seconds with completed windows, prorating the oldest by duration.
 * A zero keeps the progress count visible while the first second fills. */
double ns_live_mbps(const throughput_sample_t *previous, int count,
                    double elapsed_ms, uint64_t bytes)
{
    double total = (double)bytes;
    while (count > 0 && elapsed_ms < 2000) {
        const throughput_sample_t *sample = &previous[--count];
        double take = fmin(sample->duration_ms, 2000 - elapsed_ms);
        total += sample->size_bytes * take / sample->duration_ms;
        elapsed_ms += take;
    }
    return elapsed_ms >= 1000 ? total * 0.008 / elapsed_ms : 0;
}

static void frame(const reading_t *r, unsigned index)
{
    char line[64];
    const char *unit = strstr(r->stage, "latency") ? "ms" : "Mbps";
    if (r->total > 0 && r->value > 0)
        snprintf(line, sizeof(line), "%s  %.2f %s", r->stage, r->value, unit);
    else if (r->total > 1)
        snprintf(line, sizeof(line), "%s  %d/%d", r->stage, r->current, r->total);
    else
        snprintf(line, sizeof(line), "%s", r->stage);
    fprintf(stderr, "\r%c %-36.36s\r", "|/-\\"[index % 4], line);
}

static void *progress_writer(void *opaque)
{
    const output_t *output = opaque;
    bool visible = false;
    pthread_mutex_lock(&mutex);
    for (;;) {
        if ((paused || stopping) && !visible && !pending) {
            if (stopping) break;
            idle = true;
            pthread_cond_signal(&wake);
            pthread_cond_wait(&wake, &mutex);
            idle = false;
            continue;
        }
        if (!spin && !pending) {
            pthread_cond_wait(&wake, &mutex);
            continue;
        }

        reading_t r = latest, display = spinner;
        bool log = pending;
        bool draw = spin && !paused && !stopping;
        pending = false;
        pthread_mutex_unlock(&mutex);
        if (visible && (log || !draw)) fprintf(stderr, "\r%38s\r", "");
        if (log) output_progress(output, r.stage, r.current, r.total, r.value);
        if (draw) frame(&display, (unsigned)(timing_monotonic_ms() / 100));
        fflush(stderr);
        visible = draw;

        pthread_mutex_lock(&mutex);
        if (spin && !paused && !stopping && !pending) {
            /* Only the animation has a timer. Producers never wait for a frame. */
            int64_t ms = timing_now_ms() + 100;
            struct timespec next = {.tv_sec = ms / 1000, .tv_nsec = (ms % 1000) * 1000000};
            pthread_cond_timedwait(&wake, &mutex, &next);
        }
    }
    pthread_mutex_unlock(&mutex);
    return NULL;
}

bool ns_progress_start(output_t *output, const char *stage)
{
    const char *env = getenv("NETSPEED_PROGRESS");
    bool forced = env && *env;
    if (output->quiet || (forced && (!strcmp(env, "0") ||
        !strcasecmp(env, "false") || !strcasecmp(env, "no")))) return false;
    spin = output->text_mode && !output->no_spinner && isatty(STDERR_FILENO);
    lines = forced || output->verbose;
    if (!spin && !lines) return false;
    spinner = (reading_t){.stage = stage};
    pending = paused = idle = stopping = false;
    active = pthread_create(&writer, NULL, progress_writer, output) == 0;
    return active;
}

void ns_progress_update(const char *stage, int current, int total, double value)
{
    if (strcmp(stage, "packet-loss") == 0 && total > 100 &&
        current != total && current % (total / 100) != 0) return;
    pthread_mutex_lock(&mutex);
    /* Stage names in the CLI are string literals. */
    latest = (reading_t){stage, current, total, value};
    /* Loaded probes run alongside the transfers. Keep those RTTs in
     * detailed output without replacing the rate on the spinner. */
    if (strcmp(stage, "loaded-latency") && strcmp(stage, "download latency") &&
        strcmp(stage, "upload latency"))
        spinner = latest;
    if (lines) {
        pending = true;
        pthread_cond_signal(&wake);
    }
    pthread_mutex_unlock(&mutex);
}

/* Called between measurements, after producers join. Keep permanent rows
 * ordered even when stdout and stderr point to the same terminal. */
void ns_progress_pause(void)
{
    if (!active) return;
    pthread_mutex_lock(&mutex);
    paused = true;
    pthread_cond_signal(&wake);
    while (!idle || pending) pthread_cond_wait(&wake, &mutex);
    pthread_mutex_unlock(&mutex);
}

void ns_progress_resume(const char *stage)
{
    fflush(stdout);
    if (!active) return;
    pthread_mutex_lock(&mutex);
    if (strcmp(spinner.stage, stage)) spinner = (reading_t){.stage = stage};
    paused = false;
    pthread_cond_signal(&wake);
    pthread_mutex_unlock(&mutex);
}

void ns_progress_stop(void)
{
    if (!active) return;
    pthread_mutex_lock(&mutex);
    stopping = true;
    pthread_cond_signal(&wake);
    pthread_mutex_unlock(&mutex);
    pthread_join(writer, NULL);
    active = false;
}
