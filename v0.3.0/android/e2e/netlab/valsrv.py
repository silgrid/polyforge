# Validation probe stub for the Redroid flap test (run_e2e_reconnect.py): 204, except 500 for sources starting with a
# prefix listed in the flag file (one per line), so NetworkMonitor marks that network unvalidated.
import http.server, os, sys
FLAG = sys.argv[2]
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        bad = set(open(FLAG).read().split()) if os.path.exists(FLAG) else set()
        ip = self.client_address[0]
        code = 500 if any(ip.startswith(p) for p in bad) else 204
        self.send_response(code); self.send_header("Content-Length", "0"); self.end_headers()
        sys.stderr.write(f"probe {ip} {self.path} -> {code}\n"); sys.stderr.flush()
    def log_message(self, *a): pass
http.server.ThreadingHTTPServer(("0.0.0.0", int(sys.argv[1])), H).serve_forever()
