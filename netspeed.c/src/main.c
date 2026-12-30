#include "cloudflare.h"
#include <stdbool.h>
#include <unistd.h>
/* main.c - First-class protocol-v2 native C CLI. */
#include "http.h"
#include "output.h"
#include "speedtest.h"
#include "types.h"

#include <ctype.h>
#include <errno.h>
#include <limits.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include "progress.h"

static speedtest_t *global_test;

static void signal_handler(int signal_number)
{
    (void)signal_number;
    if (global_test) speedtest_abort(global_test);
}

static void usage(const char *program)
{
    fprintf(stderr, "Usage: %s [flags] [server-url]\n\n", program);
    fprintf(stderr, "A native C speed-test client for netspeedd measurement protocol v2.\n\n");
    fprintf(stderr, "Flags:\n");
    fprintf(stderr, "  -s, --server URL       Server URL (default: %s)\n", DEFAULT_SERVER_URL);
    fprintf(stderr, "      --provider MODE    auto, netspeed, or cloudflare\n");
    fprintf(stderr, "      --token TOKEN      Shared bearer token (or NETSPEED_TOKEN)\n");
    fprintf(stderr, "  -j, --json             Output results as JSON\n");
    fprintf(stderr, "  -c, --csv              Output results as CSV\n");
    fprintf(stderr, "      --quiet            Minimal output (final values only)\n");
    fprintf(stderr, "  -v, --verbose          Show detailed progress and samples\n");
    fprintf(stderr, "  -q, --quick            Quick mode (fewer samples/windows)\n");
    fprintf(stderr, "  -d, --download-only    Skip upload tests\n");
    fprintf(stderr, "  -u, --upload-only      Skip download tests\n");
    fprintf(stderr, "      --no-packet-loss   Skip the WebRTC packet test\n");
    fprintf(stderr, "      --download-payload MODE\n");
    fprintf(stderr, "                           auto, random, or zero\n");
    fprintf(stderr, "      --download-framing MODE\n");
    fprintf(stderr, "                           auto, fixed, or chunked\n");
    fprintf(stderr, "      --download-chunk-bytes N\n");
    fprintf(stderr, "                           application stream chunk size; 0=auto\n");
    fprintf(stderr, "      --download-flush MODE\n");
    fprintf(stderr, "                           auto, true, or false\n");
    fprintf(stderr, "      --turn-credentials-url URL\n");
    fprintf(stderr, "                           TURN credential endpoint for Cloudflare mode\n");
    fprintf(stderr, "      --turn-url URL     Direct TURN URL for Cloudflare loopback\n");
    fprintf(stderr, "      --turn-username USER\n");
    fprintf(stderr, "      --turn-credential PASS\n");
    fprintf(stderr, "      --insecure         Disable TLS verification in Cloudflare mode\n");
    fprintf(stderr, "      --no-spinner       Disable the terminal spinner\n");
    fprintf(stderr, "      --no-color         Accepted for compatibility (plain text is uncolored)\n");
    fprintf(stderr, "  -t, --timeout DURATION Total timeout (default: 60s)\n");
    fprintf(stderr, "  -V, --version          Show version and exit\n");
    fprintf(stderr, "  -h, --help             Show this help\n\n");
    fprintf(stderr, "Examples:\n");
    fprintf(stderr, "  %s\n", program);
    fprintf(stderr, "  %s --quick https://speed.example.com\n", program);
    fprintf(stderr, "  %s --token secret --json\n", program);
    fprintf(stderr, "  %s --provider cloudflare https://speed.cloudflare.com\n", program);
}

static void print_version(void)
{
    printf("netspeed %s commit=%s date=%s\n", NETSPEED_VERSION, NETSPEED_COMMIT, NETSPEED_BUILD_DATE);
}

static int64_t parse_duration_ms(const char *text)
{
    if (!text || !*text) return -1;
    errno = 0;
    char *end = NULL;
    double value = strtod(text, &end);
    if (errno != 0 || end == text || value <= 0) return -1;
    double multiplier = 1000.0;
    if (*end == '\0' || strcmp(end, "s") == 0) {
        multiplier = 1000.0;
    } else if (strcmp(end, "ms") == 0) {
        multiplier = 1.0;
    } else if (strcmp(end, "m") == 0) {
        multiplier = 60000.0;
    } else if (strcmp(end, "h") == 0) {
        multiplier = 3600000.0;
    } else {
        return -1;
    }
    double milliseconds = value * multiplier;
    if (milliseconds > 86400000.0) return -1;
    return (int64_t)milliseconds;
}

static int copy_argument(char *destination, size_t capacity, const char *value,
                         const char *name)
{
    if (!value || strlen(value) >= capacity) {
        fprintf(stderr, "Error: %s is too long\n", name);
        return -1;
    }
    snprintf(destination, capacity, "%s", value);
    return 0;
}

static int parse_args(int argc, char **argv, config_t *config)
{
    memset(config, 0, sizeof(*config));
    snprintf(config->server_url, sizeof(config->server_url), "%s", DEFAULT_SERVER_URL);
    config->timeout_ms = DEFAULT_TEST_TIMEOUT_MS;
    snprintf(config->download_payload, sizeof(config->download_payload), "%s", "auto");
    snprintf(config->download_framing, sizeof(config->download_framing), "%s", "auto");
    snprintf(config->download_flush, sizeof(config->download_flush), "%s", "auto");
    bool server_set = false;

    for (int index = 1; index < argc; index++) {
        const char *argument = argv[index];
        if (strcmp(argument, "-h") == 0 || strcmp(argument, "--help") == 0) {
            usage(argv[0]);
            exit(0);
        } else if (strcmp(argument, "-V") == 0 || strcmp(argument, "--version") == 0) {
            print_version();
            exit(0);
        } else if (strcmp(argument, "-s") == 0 || strcmp(argument, "--server") == 0) {
            if (++index >= argc || copy_argument(config->server_url, sizeof(config->server_url),
                                                 argv[index], "server URL") != 0) return -1;
            server_set = true;
        } else if (strcmp(argument, "--token") == 0) {
            if (++index >= argc || copy_argument(config->access_token, sizeof(config->access_token),
                                                 argv[index], "access token") != 0) return -1;
        } else if (strcmp(argument, "-j") == 0 || strcmp(argument, "--json") == 0) {
            config->json_output = true;
        } else if (strcmp(argument, "-c") == 0 || strcmp(argument, "--csv") == 0) {
            config->csv_output = true;
        } else if (strcmp(argument, "--quiet") == 0) {
            config->quiet = true;
        } else if (strcmp(argument, "-v") == 0 || strcmp(argument, "--verbose") == 0) {
            config->verbose = true;
        } else if (strcmp(argument, "-q") == 0 || strcmp(argument, "--quick") == 0) {
            config->quick = true;
        } else if (strcmp(argument, "-d") == 0 || strcmp(argument, "--download-only") == 0) {
            config->download_only = true;
        } else if (strcmp(argument, "-u") == 0 || strcmp(argument, "--upload-only") == 0) {
            config->upload_only = true;
        } else if (strcmp(argument, "--no-packet-loss") == 0) {
            config->skip_packet_loss = true;
        } else if (strcmp(argument, "--download-payload") == 0) {
            if (++index >= argc ||
                copy_argument(config->download_payload, sizeof(config->download_payload),
                              argv[index], "download payload") != 0) return -1;
        } else if (strncmp(argument, "--download-payload=", 19) == 0) {
            if (copy_argument(config->download_payload, sizeof(config->download_payload),
                              argument + 19, "download payload") != 0) return -1;
        } else if (strcmp(argument, "--download-framing") == 0) {
            if (++index >= argc ||
                copy_argument(config->download_framing, sizeof(config->download_framing),
                              argv[index], "download framing") != 0) return -1;
        } else if (strncmp(argument, "--download-framing=", 19) == 0) {
            if (copy_argument(config->download_framing, sizeof(config->download_framing),
                              argument + 19, "download framing") != 0) return -1;
        } else if (strcmp(argument, "--download-flush") == 0) {
            if (++index >= argc ||
                copy_argument(config->download_flush, sizeof(config->download_flush),
                              argv[index], "download flush") != 0) return -1;
        } else if (strncmp(argument, "--download-flush=", 17) == 0) {
            if (copy_argument(config->download_flush, sizeof(config->download_flush),
                              argument + 17, "download flush") != 0) return -1;
        } else if (strcmp(argument, "--download-chunk-bytes") == 0 ||
                   strncmp(argument, "--download-chunk-bytes=", 23) == 0) {
            const char *value = NULL;
            if (argument[22] == '=') {
                value = argument + 23;
            } else if (++index < argc) {
                value = argv[index];
            }
            errno = 0;
            char *end = NULL;
            long parsed = value ? strtol(value, &end, 10) : -1;
            if (!value || !*value || errno != 0 || !end || *end != '\0' ||
                parsed < 0 || parsed > INT_MAX) {
                fprintf(stderr, "Error: invalid download chunk size %s\n",
                        value ? value : "<missing>");
                return -1;
            }
            config->download_chunk_bytes = (int)parsed;
        } else if (strcmp(argument, "--no-spinner") == 0) {
            config->no_spinner = true;
        } else if (strcmp(argument, "--no-color") == 0) {
            config->no_color = true;
        } else if (strcmp(argument, "-t") == 0 || strcmp(argument, "--timeout") == 0) {
            if (++index >= argc) {
                fprintf(stderr, "Error: %s requires a duration\n", argument);
                return -1;
            }
            config->timeout_ms = parse_duration_ms(argv[index]);
            if (config->timeout_ms <= 0) {
                fprintf(stderr, "Error: invalid timeout duration %s\n", argv[index]);
                return -1;
            }
        } else if (argument[0] == '-') {
            fprintf(stderr, "Error: unknown option %s\n", argument);
            return -1;
        } else if (!server_set) {
            if (copy_argument(config->server_url, sizeof(config->server_url), argument,
                              "server URL") != 0) return -1;
            server_set = true;
        } else {
            fprintf(stderr, "Error: unexpected positional argument %s\n", argument);
            return -1;
        }
    }

    if (config->access_token[0] == '\0') {
        const char *environment_token = getenv("NETSPEED_TOKEN");
        if (environment_token && copy_argument(config->access_token, sizeof(config->access_token),
                                               environment_token, "NETSPEED_TOKEN") != 0) return -1;
    }
    if (strncmp(config->server_url, "http://", 7) != 0 &&
        strncmp(config->server_url, "https://", 8) != 0) {
        fprintf(stderr, "Error: server URL must start with http:// or https://\n");
        return -1;
    }
    size_t server_length = strlen(config->server_url);
    while (server_length > 8 && config->server_url[server_length - 1] == '/') {
        config->server_url[--server_length] = '\0';
    }
    if (strcasecmp(config->download_payload, "auto") != 0 &&
        strcasecmp(config->download_payload, "random") != 0 &&
        strcasecmp(config->download_payload, "zero") != 0) {
        fprintf(stderr, "Error: --download-payload must be auto, random, or zero\n");
        return -1;
    }
    if (strcasecmp(config->download_framing, "auto") != 0 &&
        strcasecmp(config->download_framing, "fixed") != 0 &&
        strcasecmp(config->download_framing, "chunked") != 0) {
        fprintf(stderr, "Error: --download-framing must be auto, fixed, or chunked\n");
        return -1;
    }
    if (strcasecmp(config->download_flush, "auto") != 0 &&
        strcasecmp(config->download_flush, "true") != 0 &&
        strcasecmp(config->download_flush, "false") != 0) {
        fprintf(stderr, "Error: --download-flush must be auto, true, or false\n");
        return -1;
    }
    if (config->download_only && config->upload_only) {
        fprintf(stderr, "Error: --download-only and --upload-only are mutually exclusive\n");
        return -1;
    }
    int output_modes = config->json_output + config->csv_output + config->quiet;
    if (output_modes > 1) {
        fprintf(stderr, "Error: choose only one of --json, --csv, or --quiet\n");
        return -1;
    }
    return 0;
}

static int netspeed_strict_main(int argc, char **argv)
{
    config_t config;
    if (parse_args(argc, argv, &config) != 0) {
        usage(argv[0]);
        return 2;
    }
    if (http_global_init() != ERR_OK) {
        fprintf(stderr, "Error: failed to initialize libcurl\n");
        return 1;
    }

    output_t output;
    output_init(&output, &config);
    speedtest_t test;
    speedtest_init(&test, &config);
    global_test = &test;

    signal(SIGINT, signal_handler);
    signal(SIGTERM, signal_handler);
#ifdef SIGPIPE
    signal(SIGPIPE, SIG_IGN);
#endif

    if (output.text_mode) test.on_report = output_stage;
    bool progress = ns_progress_start(&output, "metadata");
    if (progress) {
        speedtest_set_progress(&test, ns_progress_update);
        test.live_windows = true;
    }
    int status = speedtest_run(&test);
    ns_progress_stop();
    global_test = NULL;
    if (status != ERR_OK) {
        output_error(&output, speedtest_error(&test));
        speedtest_cleanup(&test);
        http_global_cleanup();
        return status == ERR_ARGS ? 2 : 1;
    }
    const results_t *results = speedtest_results(&test);
    if (config.json_output) {
        output_json(results);
    } else if (config.csv_output) {
        output_csv(results);
    } else if (config.quiet) {
        output_quiet(results);
    } else {
        output_results(results);
    }

    speedtest_cleanup(&test);
    http_global_cleanup();
    return 0;
}


static bool
has_cli_flag(int argc, char **argv, const char *name)
{
	int i;
	for (i = 1; i < argc; i++) {
		if (strcmp(argv[i], name) == 0)
			return true;
	}
	return false;
}

static int
run_strict_json_with_identity(int argc, char **argv)
{
	FILE *tmp;
	int saved, rc;
	long length;
	char *body, *start;
	size_t got;

	tmp = tmpfile();
	if (tmp == NULL)
		return netspeed_strict_main(argc, argv);
	fflush(stdout);
	saved = dup(STDOUT_FILENO);
	if (saved < 0 || dup2(fileno(tmp), STDOUT_FILENO) < 0) {
		if (saved >= 0)
			close(saved);
		fclose(tmp);
		return netspeed_strict_main(argc, argv);
	}
	rc = netspeed_strict_main(argc, argv);
	fflush(stdout);
	(void)dup2(saved, STDOUT_FILENO);
	close(saved);
	if (fseek(tmp, 0, SEEK_END) != 0 || (length = ftell(tmp)) < 0 ||
	    fseek(tmp, 0, SEEK_SET) != 0) {
		fclose(tmp);
		return rc;
	}
	body = calloc((size_t)length + 1, 1);
	if (body == NULL) {
		fclose(tmp);
		return rc;
	}
	got = fread(body, 1, (size_t)length, tmp);
	fclose(tmp);
	body[got] = '\0';
	start = body;
	while (*start == ' ' || *start == '\t' || *start == '\r' || *start == '\n')
		start++;
	if (*start == '{') {
		fwrite(body, 1, (size_t)(start - body), stdout);
		fputs("{\"provider\":\"netspeed\",\"measurementContract\":\"netspeed-verified-v2\",\"packetTopology\":\"server-peer\",", stdout);
		fputs(start + 1, stdout);
	} else {
		fwrite(body, 1, got, stdout);
	}
	free(body);
	return rc;
}

int
main(int argc, char **argv)
{
	int compat_status;

	compat_status = ns_cloudflare_dispatch(&argc, &argv);
	if (compat_status >= 0)
		return compat_status;
	if (has_cli_flag(argc, argv, "--json"))
		return run_strict_json_with_identity(argc, argv);
	return netspeed_strict_main(argc, argv);
}
