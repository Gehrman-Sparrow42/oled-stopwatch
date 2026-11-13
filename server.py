import http.server
import os
import socketserver
import sys
import webbrowser

PORT = 8110
DIRECTORY = os.path.dirname(os.path.abspath(__file__))

class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=DIRECTORY, **kwargs)

    def log_message(self, format, *args):
        # Quiet down standard HTTP logs for a cleaner terminal
        pass

class ThreadingStaticServer(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True


def create_server(port: int = PORT, host: str = "127.0.0.1") -> ThreadingStaticServer:
    return ThreadingStaticServer((host, port), Handler)


def run():
    os.chdir(DIRECTORY)
    url = f"http://127.0.0.1:{PORT}"
    try:
        httpd = create_server(PORT)
    except OSError as exc:
        print(f"Port {PORT} is already in use or unavailable ({exc}).")
        if "--no-browser" not in sys.argv:
            webbrowser.open(url)
        return
    with httpd:
        print("=====================================================")
        print("   CHRONO OLED - High-Precision Browser Stopwatch    ")
        print(f"   Server Active: {url}                           ")
        print("=====================================================")
        print("Press Ctrl+C to terminate.")
        if "--no-browser" not in sys.argv:
            webbrowser.open(url)
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            print("\nServer stopped.")

if __name__ == "__main__":
    run()
