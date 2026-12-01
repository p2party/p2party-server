"""Check the STUN-only listener locally after applying its service configuration."""
import os
import socket
import struct
import sys


def request(sock, method, attributes=b""):
    transaction = os.urandom(12)
    header = struct.pack("!HHI12s", method, len(attributes), 0x2112A442, transaction)
    sock.send(header + attributes)
    try:
        packet = sock.recv(2048)
    except socket.timeout:
        return None
    if len(packet) < 20 or packet[4:20] != header[4:20]:
        raise RuntimeError("Unexpected STUN transaction response")
    return struct.unpack_from("!H", packet)[0]


port = int(sys.argv[1]) if len(sys.argv) > 1 else 3478
with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
    sock.connect(("127.0.0.1", port))
    sock.settimeout(1)
    if request(sock, 0x0001) != 0x0101:
        sys.exit("STUN binding failed")
    # Coturn in stun-only mode ignores Allocate, including authentication
    # challenges. An ordinary TURN service answers this with a challenge.
    udp_transport = struct.pack("!HHI", 0x0019, 4, 17 << 24)
    if any(request(sock, 0x0003, udp_transport) is not None for _ in range(2)):
        sys.exit("Listener processes TURN allocations")
    if request(sock, 0x0001) != 0x0101:
        sys.exit("STUN listener unavailable after allocation check")
print("STUN binding available, TURN disabled")
