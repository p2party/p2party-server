"""Exercise an ordinary refreshed allocation in a disposable, offline Linux netns.

Run as root inside a fresh 'unshare --net' namespace on Ubuntu with iproute2 and
python3-aioice installed. Supply the patched turnserver binary and a grant length.
"""

import asyncio
import base64
import fcntl
import hashlib
import hmac
import json
import os
from pathlib import Path
import secrets
import ssl
import subprocess
import sys
import tempfile
import time

from aioice import stun
from aioice.turn import TurnClientTcpProtocol, TurnClientUdpProtocol


SERVER = ("192.0.2.10", 58678)
TLS_SERVER = (SERVER[0], 58680)
PEER = ("192.0.2.11", 58679)


class Inbox(asyncio.DatagramProtocol):
    def __init__(self):
        self.packets = asyncio.Queue()

    def datagram_received(self, data, addr):
        self.packets.put_nowait((data, addr))


async def receive(inbox, expected):
    payload, addr = await asyncio.wait_for(inbox.packets.get(), timeout=1)
    assert payload == expected, (payload, expected)
    return addr


async def allocate(secret, expiry, *, grant_id=None, trust=None):
    name = f"{expiry}:{grant_id or secrets.token_urlsafe(16)}"
    marker = Path(os.environ["P2PARTY_TURN_GRANTS_DIR"], name)
    try:
        with marker.open("xb") as file:
            file.write(b"\x01")
    except FileExistsError:
        pass
    password = base64.b64encode(hmac.digest(secret.encode(), name.encode(), hashlib.sha512)).decode()
    loop = asyncio.get_running_loop()
    if trust:
        transport, client = await loop.create_connection(
            lambda: TurnClientTcpProtocol(TLS_SERVER, name, password, lifetime=600, channel_refresh_time=500),
            *TLS_SERVER, ssl=trust, server_hostname="relay.test",
        )
    else:
        transport, client = await loop.create_datagram_endpoint(
            lambda: TurnClientUdpProtocol(SERVER, name, password, lifetime=600, channel_refresh_time=500),
            remote_addr=SERVER,
        )
    try:
        client.receiver = Inbox()
        address = await asyncio.wait_for(client.connect(), timeout=3)
        return transport, client, address
    except BaseException:
        transport.close()
        raise


async def refresh(client):
    request = stun.Message(stun.Method.REFRESH, stun.Class.REQUEST)
    request.attributes["LIFETIME"] = 600
    response, _ = await asyncio.wait_for(client.request_with_retry(request), timeout=2)
    return response.attributes["LIFETIME"]


async def exercise_bandwidth(secret, trust, single_grant_capacity):
    """Four allocations send normal datagrams inside the same UTC second."""
    peer, incoming = await asyncio.get_running_loop().create_datagram_endpoint(Inbox, local_addr=PEER)
    expiry, grant_id = int(time.time()) + 30, secrets.token_urlsafe(16)
    allocations = []
    try:
        for tls in [None, trust, None, trust]:
            transport, client, relay = await allocate(secret, expiry, grant_id=grant_id, trust=tls)
            allocations.append((transport, client, relay))
            await client.send_data(b"bind", PEER)
            assert await receive(incoming, b"bind") == relay
            peer.sendto(b"bound", relay)
            await receive(client.receiver, b"bound")

        # 996 payload bytes + 4 channel bytes. Each allocation offers 12,000
        # bytes per direction, below its own limit. The group offers 48,000.
        data = b"x" * 996
        rows = []
        for _ in range(2):
            second = int(time.time()) + 1
            await asyncio.sleep(second + .15 - time.time())
            for _ in range(12):
                for _, client, relay in allocations:
                    await client.send_data(data, PEER)
                    peer.sendto(data, relay)
                await asyncio.sleep(.005)
            await asyncio.sleep(.12)
            assert int(time.time()) == second, "reschedule the trial on an idle runner"
            sent = {relay: 0 for _, _, relay in allocations}
            while not incoming.packets.empty():
                payload, relay = incoming.packets.get_nowait()
                assert payload == data
                sent[relay] += 1
            received = []
            for _, client, _ in allocations:
                count = 0
                while not client.receiver.packets.empty():
                    payload, addr = client.receiver.packets.get_nowait()
                    assert payload == data and addr == PEER
                    count += 1
                received.append(count)
            assert all(sent.values()) and all(received)
            assert sum(sent.values()) == 32 and sum(received) == 32, (sent, received)
            rows.append({"toPeers": sum(sent.values()) * 1000, "fromPeers": sum(received) * 1000})
        if single_grant_capacity:
            try:
                extra_transport, extra, _ = await allocate(secret, expiry)
            except stun.TransactionFailed as refusal:
                assert refusal.response.attributes["ERROR-CODE"][0] == 486
            else:
                await extra.delete()
                extra_transport.close()
                raise AssertionError("an independent grant exceeded the relay capacity")
        print(json.dumps({"allocations": ["udp", "tls", "udp", "tls"], "offeredPerDirection": 48000,
                          "deliveredTURNBytesPerSecond": rows, "serverCapacityBytesPerSecond":
                          32000 if single_grant_capacity else 4000000}), flush=True)
    finally:
        await asyncio.gather(*(client.delete() for _, client, _ in allocations))
        peer.close()


async def exercise_return(secret, trust):
    peer, incoming = await asyncio.get_running_loop().create_datagram_endpoint(Inbox, local_addr=PEER)
    expiry, grant_id = int(time.time()) + 120, secrets.token_urlsafe(16)
    clients = []
    try:
        for tls in [None, trust, None, trust]:
            transport, client, relay = await allocate(secret, expiry, grant_id=grant_id, trust=tls)
            clients.append((transport, client, relay))
            await client.send_data(b"before return", PEER)
            assert await receive(incoming, b"before return") == relay
            peer.sendto(b"before return", relay)
            await receive(client.receiver, b"before return")
        marker = Path(os.environ["P2PARTY_TURN_GRANTS_DIR"], f"{expiry}:{grant_id}")
        with marker.open("r+b", buffering=0) as file:
            try:
                fcntl.flock(file, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                pass
            else:
                raise AssertionError("grant slot reported free with live allocations")
            file.write(b"\x00")
            os.fsync(file.fileno())
            start = time.monotonic()
            for _, client, relay in clients:
                await client.send_data(b"returned", PEER)
                peer.sendto(b"returned", relay)
            while True:
                try:
                    fcntl.flock(file, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    assert time.monotonic() - start < 3, "returned grant still holds capacity"
                    await asyncio.sleep(.025)
            elapsed_ms = round((time.monotonic() - start) * 1000)
        assert incoming.packets.empty() and all(client.receiver.packets.empty() for _, client, _ in clients)
        for tls in [None, trust]:
            try:
                reopened = await allocate(secret, expiry, grant_id=grant_id, trust=tls)
            except stun.TransactionFailed as refusal:
                assert refusal.response.attributes["ERROR-CODE"][0] == 486
            else:
                await reopened[1].delete()
                raise AssertionError("a returned credential opened a new allocation")
        transport, fresh, relay = await allocate(secret, int(time.time()) + 60)
        try:
            await fresh.send_data(b"next room", PEER)
            assert await receive(incoming, b"next room") == relay
        finally:
            await fresh.delete()
            transport.close()
        print(json.dumps({"returnedAllocations": len(clients), "retiredWithinMs": elapsed_ms,
                          "returnedCredentialRefused": ["udp", "tls"], "nextRoomDelivered": True}), flush=True)
    finally:
        for transport, client, _ in clients:
            client.refresh_task.cancel()
            transport.close()
        peer.close()


async def exercise(secret, duration):
    peer, incoming = await asyncio.get_running_loop().create_datagram_endpoint(Inbox, local_addr=PEER)
    expiry = int(time.time()) + duration
    transport, client, relay = await allocate(secret, expiry)
    try:
        await client.send_data(b"first", PEER)
        assert await receive(incoming, b"first") == relay
        peer.sendto(b"reply", relay)
        assert await receive(client.receiver, b"reply") == PEER

        # aioice also refreshes normally through the grant. Observe an explicit
        # refresh just before expiry and keep passing traffic in both directions.
        await asyncio.sleep(max(0, expiry - time.time() - 3))
        before_refresh = int(time.time())
        remaining = await refresh(client)
        assert 0 < remaining <= expiry - before_refresh, remaining
        delivered = 0
        while time.time() < expiry - 0.15:
            await client.send_data(b"active", PEER)
            await receive(incoming, b"active")
            peer.sendto(b"active reply", relay)
            await receive(client.receiver, b"active reply")
            delivered += 1
            await asyncio.sleep(0.06)
        assert delivered
        await asyncio.sleep(max(0, expiry - time.time()) + 0.015)
        for _ in range(5):
            await client.send_data(b"after grant", PEER)
            peer.sendto(b"after grant", relay)
            await asyncio.sleep(0.05)
        assert incoming.packets.empty() and client.receiver.packets.empty(), "traffic crossed the grant deadline"

        # A fresh client and grant still use this peer and this running relay.
        fresh_transport, fresh, fresh_relay = await allocate(secret, int(time.time()) + 10)
        try:
            await fresh.send_data(b"control", PEER)
            assert await receive(incoming, b"control") == fresh_relay
        finally:
            fresh.refresh_task.cancel()
            fresh_transport.close()
        print(json.dumps({"grantSeconds": duration, "refreshLifetimeSeconds": remaining,
                          "bidirectionalExchangesNearExpiry": delivered, "afterExpiryDelivered": 0,
                          "freshGrantDelivered": True}), flush=True)
    finally:
        client.refresh_task.cancel()
        transport.close()
        peer.close()


def main():
    binary = Path(sys.argv[1]).resolve(strict=True)
    seconds = int(sys.argv[2]) if len(sys.argv) > 2 else 8
    single_grant_capacity = "--single-grant-capacity" in sys.argv[3:]
    if not 6 <= seconds <= 900:
        raise ValueError("use a grant between 6 and 900 seconds")
    links = json.loads(subprocess.check_output(["ip", "-json", "link", "show"]))
    if [link["ifname"] for link in links] != ["lo"] or subprocess.check_output(["ip", "route", "show", "default"]):
        raise RuntimeError("run in a new, empty network namespace")
    subprocess.run(["ip", "link", "add", "lab", "type", "dummy"], check=True)
    subprocess.run(["ip", "link", "set", "lab", "up"], check=True)
    subprocess.run(["ip", "link", "set", "lo", "up"], check=True)
    for host in (SERVER[0], PEER[0]):
        subprocess.run(["ip", "addr", "add", host + "/32", "dev", "lab"], check=True)
    with tempfile.TemporaryDirectory() as work:
        permits = Path(work, "grants")
        permits.mkdir(mode=0o700)
        os.environ["P2PARTY_TURN_GRANTS_DIR"] = str(permits)
        secret = secrets.token_hex(32)
        cert, key = Path(work, "server.pem"), Path(work, "key.pem")
        subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
                        "-subj", "/CN=relay.test", "-addext", "subjectAltName=DNS:relay.test",
                        "-keyout", key, "-out", cert], check=True, stderr=subprocess.DEVNULL)
        trust = ssl.create_default_context(cafile=cert)
        config = Path(work, "turnserver.conf")
        config.write_text(f"""listening-ip={SERVER[0]}
relay-ip={SERVER[0]}
listening-port={SERVER[1]}
tls-listening-port={TLS_SERVER[1]}
cert={cert}
pkey={key}
min-port=58700
max-port=58760
realm=relay.test
use-auth-secret
static-auth-secret={secret}
user-quota=4
max-bps=32000
bps-capacity={32000 if single_grant_capacity else 4000000}
total-quota=200
max-allocate-lifetime=600
no-tcp-relay
no-dtls
no-cli
relay-threads=3
pidfile={work}/pid
log-file=/dev/null
no-stdout-log
""")
        with subprocess.Popen([binary, "-c", config], cwd=work, stdout=subprocess.DEVNULL) as server:
            try:
                # The first Allocate uses aioice's ordinary transaction retries.
                asyncio.run(exercise_bandwidth(secret, trust, single_grant_capacity))
                # Coturn acknowledges an explicit release before its teardown timer fires.
                time.sleep(1.2)
                asyncio.run(exercise_return(secret, trust))
                time.sleep(1.2)
                asyncio.run(exercise(secret, seconds))
                assert server.poll() is None
            finally:
                server.terminate()


if __name__ == "__main__":
    main()
