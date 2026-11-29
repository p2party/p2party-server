#!/usr/bin/env python3
"""Exercise the portable worker with existing public ML-DSA and SLH-DSA vectors."""
import base64
import hashlib
import json
import struct
import subprocess
import sys
from pathlib import Path

binary, vector_file = sys.argv[1:]
vectors = json.loads(Path(vector_file).read_text())
if len(vectors) != 2:
    raise ValueError("expected both public signature suites")
for suite, width, vector in zip((1, 2), (1952, 48), vectors):
    wire = base64.b64decode(vector["request"], validate=True)[183:]
    body, signature = wire[:244 + width], wire[244 + width:]
    if body[114] != suite:
        raise ValueError("unexpected public suite")
    digest = hashlib.sha512(b"\x09move/body" + body).digest()
    for valid in (True, False):
        sig = signature if valid else signature[:-1] + bytes([signature[-1] ^ 1])
        request = (bytes([2, suite, 0]) + digest + struct.pack(">H", width) +
                   body[244:] + struct.pack(">H", len(sig)) + sig)
        reply = subprocess.run([binary], input=struct.pack(">I", len(request)) + request,
                               check=True, capture_output=True, timeout=5).stdout
        if reply != (b"\x00\x00\x00\x01\x01" if valid else b"\x00\x00\x00\x03\x00\x00\x0a"):
            raise ValueError("native signature check disagrees with public fixture")
print("ML-DSA-65 and SLH-DSA-SHA2-192s verified and rejected altered signatures.")
