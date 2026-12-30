//go:build (openbsd || freebsd) && cgo

package server

/*
#include <sys/types.h>
#include <sys/socket.h>
#include <sys/ioctl.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <unistd.h>

// The two systems expose different tcp_info layouts. Read the native
// structure through the installed headers instead of assuming offsets.
static int read_tcp_info(int fd, struct tcp_info *info, int *queued) {
	socklen_t size = sizeof(*info);
	if (getsockopt(fd, IPPROTO_TCP, TCP_INFO, info, &size) != 0)
		return -1;
	if (ioctl(fd, FIONREAD, queued) != 0)
		*queued = -1;
#ifdef __OpenBSD__
	// Extended TCP counters can be withheld for unprivileged processes.
	if (geteuid() != 0)
		return 0;
#endif
	return 1;
}
*/
import "C"

func socketTCP(fd uintptr) *tcpSample {
	var info C.struct_tcp_info
	var queued C.int
	status := C.read_tcp_info(C.int(fd), &info, &queued)
	if status < 0 {
		return nil
	}
	s := &tcpSample{gauges: tcpGauges{
		RTTUs: uint32(info.tcpi_rtt), RTTVarUs: uint32(info.tcpi_rttvar),
		RTOUs: uint32(info.tcpi_rto), ReceiveSpace: uint32(info.tcpi_rcv_space),
	}}
	if queued >= 0 {
		n := int(queued)
		s.gauges.ReceiveQueue = &n
	}
	if status > 0 {
		s.counters = &tcpCounters{ServerRetransmits: uint32(info.tcpi_snd_rexmitpack), OutOfOrderPackets: uint32(info.tcpi_rcv_ooopack)}
	}
	return s
}
