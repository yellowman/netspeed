package server

import "golang.org/x/sys/unix"

func socketTCP(fd uintptr) *tcpSample {
	info, err := unix.GetsockoptTCPInfo(int(fd), unix.IPPROTO_TCP, unix.TCP_INFO)
	if err != nil {
		return nil
	}
	s := &tcpSample{
		gauges: tcpGauges{
			RTTUs: info.Rtt, RTTVarUs: info.Rttvar, RTOUs: info.Rto, ReceiveSpace: info.Rcv_space,
		},
		counters: &tcpCounters{
			BytesReceived: &info.Bytes_received, DataSegmentsIn: &info.Data_segs_in,
			OutOfOrderPackets: info.Rcv_ooopack, ServerRetransmits: info.Total_retrans,
		},
	}
	if n, err := unix.IoctlGetInt(int(fd), unix.TIOCINQ); err == nil {
		s.gauges.ReceiveQueue = &n
	}
	return s
}
