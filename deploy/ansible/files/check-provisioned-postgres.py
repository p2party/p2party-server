#!/usr/bin/env python3
"""Authenticate PostgreSQL using the signaling service's installed trust anchor."""
import ipaddress
import os
import socket
import ssl
import stat
import struct
import subprocess
import sys
import time


def check(host, port, ca):
    if not ipaddress.ip_address(host).is_private:
        raise ValueError("Expected the configured private PostgreSQL IP")
    for path, kind in ((os.path.dirname(ca), stat.S_ISDIR), (ca, stat.S_ISREG)):
        info = os.lstat(path)
        if not kind(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise ValueError("Expected a root-owned PostgreSQL trust anchor")
    renewal = 30 * 24 * 3600
    subprocess.run(
        ["openssl", "x509", "-in", ca, "-checkend", str(renewal), "-noout"],
        check=True, capture_output=True, timeout=5,
    )
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    context.load_verify_locations(cafile=ca)
    with socket.create_connection((host, int(port)), timeout=5) as connection:
        connection.sendall(struct.pack("!II", 8, 80877103))  # PostgreSQL SSLRequest
        if connection.recv(1) != b"S":
            raise ValueError("PostgreSQL requires a verified TLS connection")
        with context.wrap_socket(connection, server_hostname=host) as tls:
            expiry = ssl.cert_time_to_seconds(tls.getpeercert()["notAfter"])
            if expiry < time.time() + renewal:
                raise ValueError("The PostgreSQL certificate requires renewal")
            print("Verified the PostgreSQL trust chain, IP and renewal window")


if __name__ == "__main__":
    check(*sys.argv[1:])
