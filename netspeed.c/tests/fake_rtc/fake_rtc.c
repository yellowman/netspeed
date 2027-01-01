#include <rtc/rtc.h>

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#define TEST_PC 1
#define TEST_DC 2
#define TEST_FRAME_SIZE 1200
#define TEST_PACKET_TYPE_ACK 2

static void *pc_user;
static void *dc_user;
static rtcStateChangeCallbackFunc state_callback;
static rtcGatheringStateCallbackFunc gathering_callback;
static rtcOpenCallbackFunc open_callback;
static rtcClosedCallbackFunc closed_callback;
static rtcErrorCallbackFunc error_callback;
static rtcMessageCallbackFunc message_callback;

static void write_u64(uint8_t *destination, uint64_t value)
{
    for (int index = 7; index >= 0; index--) {
        destination[index] = (uint8_t)value;
        value >>= 8;
    }
}

void rtcInitLogger(rtcLogLevel level, rtcLogCallbackFunc cb)
{
    (void)level;
    (void)cb;
}

void rtcSetUserPointer(int id, void *ptr)
{
    if (id == TEST_PC) pc_user = ptr;
    if (id == TEST_DC) dc_user = ptr;
}

int rtcCreatePeerConnection(const rtcConfiguration *config)
{
    if (config->iceTransportPolicy != RTC_TRANSPORT_POLICY_RELAY) return -1;
    return TEST_PC;
}

int rtcClosePeerConnection(int pc)
{
    if (pc == TEST_PC && state_callback) state_callback(pc, RTC_CLOSED, pc_user);
    return 0;
}

int rtcDeletePeerConnection(int pc)
{
    (void)pc;
    return 0;
}

int rtcSetStateChangeCallback(int pc, rtcStateChangeCallbackFunc cb)
{
    (void)pc;
    state_callback = cb;
    return 0;
}

int rtcSetGatheringStateChangeCallback(int pc, rtcGatheringStateCallbackFunc cb)
{
    (void)pc;
    gathering_callback = cb;
    return 0;
}

int rtcSetLocalDescription(int pc, const char *type)
{
    (void)type;
    if (gathering_callback) gathering_callback(pc, RTC_GATHERING_COMPLETE, pc_user);
    return 0;
}

int rtcGetLocalDescription(int pc, char *buffer, int size)
{
    (void)pc;
    const char *offer = getenv("TEST_NO_RELAY")
        ? "v=0\r\na=candidate:1 1 UDP 1 192.0.2.1 4000 typ host\r\n"
        : "v=0\r\na=candidate:1 1 UDP 1 192.0.2.1 4000 typ relay\r\n";
    int needed = (int)strlen(offer) + 1;
    if (!buffer) return needed;
    if (size < needed) return -4;
    memcpy(buffer, offer, (size_t)needed);
    return needed;
}

int rtcGetSelectedCandidatePair(int pc, char *local, int local_size, char *remote, int remote_size)
{
    (void)pc;
    static int calls;
    const char *host = "candidate:1 1 UDP 1 192.0.2.2 4444 typ host";
    const char *relay = "candidate:1 1 UDP 1 192.0.2.1 4000 typ relay raddr 0.0.0.0 rport 0";
    if (getenv("TEST_NO_PAIR")) return -1;
    if (getenv("TEST_DIRECT") || (getenv("TEST_SWITCH") && calls++ > 0)) relay = host;
    if ((int)strlen(host) >= remote_size || (int)strlen(relay) >= local_size) return -4;
    memcpy(local, relay, strlen(relay) + 1);
    memcpy(remote, host, strlen(host) + 1);
    return 0;
}

int rtcSetRemoteDescription(int pc, const char *sdp, const char *type)
{
    (void)sdp;
    (void)type;
    if (state_callback) state_callback(pc, RTC_CONNECTED, pc_user);
    if (open_callback) open_callback(TEST_DC, dc_user);
    return 0;
}

int rtcCreateDataChannelEx(int pc, const char *label, const rtcDataChannelInit *init)
{
    (void)pc;
    (void)label;
    (void)init;
    return TEST_DC;
}

int rtcSetOpenCallback(int id, rtcOpenCallbackFunc cb)
{
    (void)id;
    open_callback = cb;
    return 0;
}

int rtcSetClosedCallback(int id, rtcClosedCallbackFunc cb)
{
    (void)id;
    closed_callback = cb;
    return 0;
}

int rtcSetErrorCallback(int id, rtcErrorCallbackFunc cb)
{
    (void)id;
    error_callback = cb;
    return 0;
}

int rtcSetMessageCallback(int id, rtcMessageCallbackFunc cb)
{
    (void)id;
    message_callback = cb;
    return 0;
}

int rtcGetBufferedAmount(int id)
{
    (void)id;
    /* A drain races the first observation of the high-water mark. */
    static int samples;
    if (getenv("TEST_DRAIN") && samples++ == 0) return 48 * TEST_FRAME_SIZE;
    return getenv("TEST_BACKLOG") ? 64 * TEST_FRAME_SIZE : 0;
}

int rtcSetBufferedAmountLowThreshold(int id, int amount)
{
    (void)id;
    (void)amount;
    return 0;
}

int rtcSetBufferedAmountLowCallback(int id, rtcOpenCallbackFunc cb)
{
    (void)id;
    (void)cb;
    return 0;
}

int rtcSendMessage(int id, const char *data, int size)
{
    if (getenv("TEST_SEND_FAIL")) return -1;
    if (id != TEST_DC || !data || size != TEST_FRAME_SIZE || !message_callback) return -1;
    uint8_t *ack = malloc(TEST_FRAME_SIZE);
    if (!ack) {
        if (error_callback) error_callback(id, "allocation failure", dc_user);
        return -1;
    }
    memcpy(ack, data, TEST_FRAME_SIZE);
    ack[5] = TEST_PACKET_TYPE_ACK;
    write_u64(ack + 20, 1U);
    message_callback(id, (const char *)ack, TEST_FRAME_SIZE, dc_user);
    message_callback(id, (const char *)ack, TEST_FRAME_SIZE, dc_user);
    free(ack);
    return 0;
}

int rtcClose(int id)
{
    if (id == TEST_DC && closed_callback) closed_callback(id, dc_user);
    return 0;
}

int rtcDeleteDataChannel(int dc)
{
    (void)dc;
    return 0;
}
