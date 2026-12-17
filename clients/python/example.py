"""Usage: python3 example.py node /path/to/adf/cli/dist-archive/legacy-bin.js serve-stdio --data-dir /tmp/adf-example"""
import sys
from adf_client import Client

with Client.open(sys.argv[1:], {"name": "example", "version": "1", "language": "python"}) as client:
    print(client.call("inspect"))
