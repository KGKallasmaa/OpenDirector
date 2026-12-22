"""Loopback stand-in for the ComfyUI process in the Windows installer smoke test."""
import json
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer

import smoke_dependency
import torch

assert smoke_dependency.VALUE == 'installed' and torch.cuda.is_available()


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path != '/system_stats':
            self.send_error(404)
            return
        self.send_response(200)
        self.end_headers()
        self.wfile.write(json.dumps({'system': {'argv': sys.argv}}).encode())


HTTPServer(('127.0.0.1', int(sys.argv[sys.argv.index('--port') + 1])), Handler).serve_forever()
