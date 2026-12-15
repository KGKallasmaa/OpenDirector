"""Opt-in, single-owner HTTPS entry point for an isolated private workspace."""
import argparse
from base64 import b64encode
from hmac import compare_digest
from ipaddress import IPv4Address, IPv4Network
from pathlib import Path

import uvicorn
from fastapi import Request, Response


class LanAccess:
    def __init__(self, address: str, port: int, password: bytes):
        ip = IPv4Address(address)
        if not any(ip in IPv4Network(net) for net in ('10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16')):
            raise ValueError(address)
        if not 1024 <= port <= 65535:
            raise ValueError(port)
        self.authority = f'{ip}:{port}'
        if len(password) < 32 or not password.isascii() or not password.isalnum():
            raise ValueError('OpenDirector')
        self.expected_authorization = b'Basic ' + b64encode(b'od:' + password)

    def reject(self, request: Request) -> Response | None:
        headers = request.headers
        if request.scope['scheme'] != 'https' or headers.getlist('host') != [self.authority]:
            return Response(status_code=403)
        if headers.getlist('origin') not in ([], [f'https://{self.authority}']):
            return Response(status_code=403)
        if headers.get('sec-fetch-site') in ('cross-site', 'same-site'):
            return Response(status_code=403)
        credentials = headers.getlist('authorization')
        if len(credentials) != 1 or not compare_digest(
            credentials[0].encode('latin1'), self.expected_authorization
        ):
            return Response(status_code=401, headers={'WWW-Authenticate': 'Basic realm="OpenDirector"'})
        return None


def main():
    from .main import create_app

    parser = argparse.ArgumentParser()
    parser.add_argument('--address', required=True)
    parser.add_argument('--port', type=int, default=18000)
    parser.add_argument('--cert', required=True)
    parser.add_argument('--key', required=True)
    parser.add_argument('--password-file', type=Path, required=True)
    args = parser.parse_args()
    password = args.password_file.read_bytes().strip()
    access = LanAccess(args.address, args.port, password)
    del password
    uvicorn.run(create_app(lan_access=access), host=args.address, port=args.port,
                ssl_certfile=args.cert, ssl_keyfile=args.key, proxy_headers=False,
                access_log=False, ws='none', timeout_graceful_shutdown=15)


if __name__ == '__main__':
    main()
