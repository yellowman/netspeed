#include "timing.h"

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <stdio.h>
#include <unistd.h>

bool timing_event_init(timing_event_t *event)
{
    int fd[2];
    event->read_fd = event->write_fd = -1;
    if (pipe(fd) < 0) return false;
    if (fcntl(fd[1], F_SETFL, O_NONBLOCK) < 0) {
        close(fd[0]);
        close(fd[1]);
        return false;
    }
    event->read_fd = fd[0];
    event->write_fd = fd[1];
    return true;
}

void timing_event_close(timing_event_t *event)
{
    if (event->write_fd >= 0) close(event->write_fd);
    if (event->read_fd >= 0) close(event->read_fd);
    event->read_fd = event->write_fd = -1;
}

/* Called from the SIGINT/SIGTERM handler as well as WebRTC callbacks.
 * A full pipe already has a wakeup pending. */
void timing_event_signal(const timing_event_t *event)
{
    int saved_errno = errno;
    while (write(event->write_fd, "!", 1) < 0 && errno == EINTR) {}
    errno = saved_errno;
}

bool timing_event_wait(const timing_event_t *event, int64_t until_ms)
{
    struct pollfd pfd = {.fd = event->read_fd, .events = POLLIN};
    for (;;) {
        int64_t left = until_ms - timing_monotonic_ms();
        if (left <= 0) return false;
        int rc = poll(&pfd, 1, left > INT_MAX ? INT_MAX : (int)left);
        if (rc < 0 && errno == EINTR) continue;
        if (rc <= 0 || !(pfd.revents & POLLIN)) return false;
        char buffer[64];
        ssize_t count = read(pfd.fd, buffer, sizeof(buffer));
        if (count < 0 && errno == EINTR) continue;
        return count > 0;
    }
}

void timing_now(struct timespec *ts)
{
    clock_gettime(CLOCK_MONOTONIC, ts);
}

int64_t timing_now_ms(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

int64_t timing_monotonic_ms(void)
{
    struct timespec ts;
    timing_now(&ts);
    return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

double timing_diff_ms(const struct timespec *start, const struct timespec *end)
{
    return (double)(end->tv_sec - start->tv_sec) * 1000.0 +
           (double)(end->tv_nsec - start->tv_nsec) / 1000000.0;
}

double timing_diff_sec(const struct timespec *start, const struct timespec *end)
{
    return timing_diff_ms(start, end) / 1000.0;
}

void timing_sleep_ms(int ms)
{
    if (ms <= 0) {
        return;
    }
    struct timespec requested = {.tv_sec = ms / 1000, .tv_nsec = (long)(ms % 1000) * 1000000L};
    while (nanosleep(&requested, &requested) != 0) {
        continue;
    }
}

void timing_format_rfc3339_ms(int64_t unix_ms, char *buffer, size_t buffer_len)
{
    time_t seconds = (time_t)(unix_ms / 1000);
    int millis = (int)(unix_ms % 1000);
    if (millis < 0) {
        millis += 1000;
        seconds--;
    }
    struct tm tm_value;
    if (gmtime_r(&seconds, &tm_value) == NULL) {
        if (buffer_len > 0) {
            buffer[0] = '\0';
        }
        return;
    }
    char prefix[32];
    strftime(prefix, sizeof(prefix), "%Y-%m-%dT%H:%M:%S", &tm_value);
    snprintf(buffer, buffer_len, "%s.%03dZ", prefix, millis);
}

bool timing_before_deadline(const struct timespec *deadline)
{
    struct timespec now;
    timing_now(&now);
    return now.tv_sec < deadline->tv_sec ||
           (now.tv_sec == deadline->tv_sec && now.tv_nsec < deadline->tv_nsec);
}

int64_t timing_remaining_ms(const struct timespec *deadline)
{
    struct timespec now;
    timing_now(&now);
    double remaining = timing_diff_ms(&now, deadline);
    return remaining > 0 ? (int64_t)remaining : 0;
}
