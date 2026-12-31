#!/usr/bin/env python3
"""Exercise an isolated Hub, Runner and official DSH or Kimi Code ACP process on Linux.

Offline by default. --endpoint forwards only synthetic test prompts to an
unauthenticated Chat Completions API. Cancellation and 400 are deterministic.
"""
import argparse
import json
import os
from pathlib import Path
import secrets
import signal
import shutil
import socket
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


def wait_for(check, seconds=40):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        try:
            if result := check():
                return result
        except urllib.error.HTTPError:
            raise
        except urllib.error.URLError:
            pass  # Hub may still be starting.
        time.sleep(0.25)
    raise TimeoutError(f"Timed out waiting for {check}")


def run(args, root):
    home, project = root / "home", root / "workspace"
    home.mkdir()
    project.mkdir()
    marker = "ACP-" + secrets.token_hex(5)
    (project / "source.txt").write_text(marker)
    access = secrets.token_hex(24)
    transport = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    held, release = threading.Event(), threading.Event()
    mode = "normal"
    kimi = args.agent == "kimi"
    upstream = []

    class Model(BaseHTTPRequestHandler):
        def log_message(self, *unused):
            pass

        def do_POST(self):
            if self.path != "/v1/chat/completions":
                return self.send_error(404)
            body = self.rfile.read(int(self.headers["content-length"]))
            request = json.loads(body)
            if request["model"] != args.model or access.encode() in body:
                return self.send_error(400)
            if mode == "pause":
                held.set()
                release.wait(45)
                return
            if mode == "error":
                self.send_response(400)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(b'{"error":{"message":"ACP_TEST_INVALID","type":"invalid_request_error"}}')
                return
            if args.endpoint:
                # Do not copy incoming authorization headers or proxy credentials.
                target = args.endpoint.rstrip("/") + "/chat/completions"
                req = urllib.request.Request(target, body, {"Content-Type": "application/json"})
                try:
                    response = transport.open(req, timeout=120)
                except urllib.error.HTTPError as exc:
                    response = exc
                with response:
                    upstream.append(response.status)
                    print("model HTTP", response.status, flush=True)
                    self.send_response(response.status)
                    self.send_header("Content-Type", response.headers.get_content_type())
                    self.end_headers()
                    for line in response:
                        self.wfile.write(line)
                        self.wfile.flush()
                return

            # Only the model's SSE stream is simulated. The CLI runs the actual tools.
            messages = request["messages"]
            last = messages[-1]
            transcript = json.dumps(messages)
            tool = None
            if not any(m["role"] == "tool" for m in messages):
                tool, params = "read", {"file_path": "source.txt"}
            elif last["role"] == "tool" and marker in json.dumps(last):
                tool, params = "write", {"file_path": "result.txt", "content": marker}
            if kimi and tool:
                tool = tool.title()
                params["path"] = params.pop("file_path")
            if tool:
                call = {"name": tool, "arguments": json.dumps(params)}
                delta = {"tool_calls": [{"index": 0, "id": f"t{len(messages)}", "type": "function", "function": call}]}
            else:
                text = marker if last["role"] == "tool" else "RECOVERED"
                if "RESUMED" in transcript and marker in transcript:
                    text = "RESUMED " + marker
                delta = {"content": text}
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            for data, reason in [({"role": "assistant", **delta}, None), ({}, "tool_calls" if tool else "stop")]:
                item = {"index": 0, "delta": data, "finish_reason": reason}
                chunk = {"id": "smoke", "object": "chat.completion.chunk", "created": 1,
                         "model": args.model, "choices": [item]}
                self.wfile.write(("data: " + json.dumps(chunk) + "\n\n").encode())
            self.wfile.write(b"data: [DONE]\n\n")

    server = ThreadingHTTPServer(("127.0.0.1", 0), Model)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    url = f"http://127.0.0.1:{port}"
    prefix = args.binary.name.upper()
    env = {
        "HOME": str(home), "PATH": str(Path(shutil.which("node")).parent) + ":/usr/bin:/bin",
        "LANG": "C.UTF-8", "CLI_API_TOKEN": access,
        f"{prefix}_HOME": str(home / "hub"), f"{prefix}_API_URL": url,
        f"{prefix}_LISTEN_HOST": "127.0.0.1", f"{prefix}_LISTEN_PORT": str(port),
        f"{prefix}_PUBLIC_URL": url,
    }
    if kimi:
        config = home / ".kimi-code"
        config.mkdir()
        (config / "config.toml").write_text(f'''default_model = "test-backend"
telemetry = false
cloud_instructions = false
builtin_product_skills = false
[providers.lab]
type = "openai"
api_key_env = "KIMI_TEST_KEY"
base_url = "http://127.0.0.1:{server.server_port}/v1"
[models.test-backend]
provider = "lab"
model = {json.dumps(args.model)}
max_context_size = 32768
capabilities = ["tool_use"]
[[permission.rules]]
decision = "allow"
pattern = "Write(result.txt)"
[[permission.rules]]
decision = "deny"
pattern = "Bash"
[[permission.rules]]
decision = "deny"
pattern = "Agent"
[[permission.rules]]
decision = "deny"
pattern = "AgentSwarm"
''')
        env.update(KIMI_CODE_HOME=str(config), KIMI_TEST_KEY="test-only", KIMI_CODE_TRUST_WORKSPACE="1")
        env["PATH"] = str(Path(shutil.which("kimi")).absolute().parent) + ":" + env["PATH"]
    else:
        patch = root / "smoke.patch.yml"
        overlay = Path(__file__).with_name("dsh-openai.patch.yml").read_text()
        for tool in ["subagent", "subagent-fork", "subagent-control", "agent-team", "web", "bash", "skill"]:
            overlay += f"\n- id: tool-{tool}\n  disabled: true\n"
        patch.write_text(overlay)
        env.update({
            "DSH_HOME": str(home / ".dsh"), "DSH_MODEL": args.model,
            "DSH_ENDPOINT": f"http://127.0.0.1:{server.server_port}/v1",
            "DSH_ENDPOINT_KEY": "test-only",
            f"{prefix}_DSH_ACP_COMMAND": os.path.abspath(shutil.which("dsh")),
            f"{prefix}_DSH_ACP_CONFIG": str(patch),
        })
    children = []
    token, path = "", None

    def api(route, data=None):
        raw = None if data is None else json.dumps(data).encode()
        req = urllib.request.Request(url + route, raw, {"Content-Type": "application/json"})
        if token:
            req.add_header("Authorization", "Bearer " + token)
        with transport.open(req, timeout=60) as response:
            return json.load(response)

    def start(*command):
        children.append(subprocess.Popen(
            [args.binary, *command], cwd=project, env=env, start_new_session=True,
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        ))

    def cli(*command, text=""):
        return subprocess.check_output(["node", args.entry, *command], input=text, text=True,
                                       env=env, timeout=60).strip()

    def send(text):
        key = secrets.token_hex(12)
        if args.entry:
            result = json.loads(cli("send", "--session", sid, "--id", key, text=text))
        else:
            result = api(path + "/messages", {"text": text, "localId": key})
        assert result["ok"]

    def events():
        return [m["content"]["content"].get("data", {}) for m in api(path + "/messages")["messages"]
                if m["content"]["role"] == "agent"]

    def observe(text):
        wait_for(lambda: any(text in e.get("message", "") for e in events()), 180 if args.endpoint else 25)
        print("observed", text, flush=True)

    try:
        start("hub")
        wait_for(lambda: api("/health"))
        token = api("/api/auth", {"accessToken": access})["token"]
        start("runner", "start-sync")
        machine = wait_for(lambda: api("/api/machines")["machines"])[0]["id"]
        if args.entry:
            sid = cli(args.agent, "--machine", machine, "--directory", str(project)).split("/")[-1]
        else:
            result = api(f"/api/machines/{machine}/spawn",
                         {"agent": args.agent, "startingMode": "remote", "directory": str(project)})
            assert result["type"] == "success", result.get("code")
            sid = result["sessionId"]
        path = "/api/sessions/" + sid
        native = wait_for(lambda: api(path)["session"]["metadata"].get(args.agent + "SessionId"))
        def check_identity():
            # The generic ACP message envelope has a historical "codex" type.
            # Both web views must identify the CLI from the session metadata.
            detail = api(path)["session"]["metadata"]
            summary = next(s for s in api("/api/sessions")["sessions"] if s["id"] == sid)["metadata"]
            assert detail["flavor"] == summary["flavor"] == args.agent
            assert detail[args.agent + "SessionId"] == summary["agentSessionId"] == native

        check_identity()
        print("Hub", sid, args.agent, native, flush=True)
        send("Use read on source.txt, then write to copy that exact text into result.txt. "
             "Use only those two tools in this directory. Return the copied text verbatim.")
        observe(marker)
        assert (project / "result.txt").read_text().strip() == marker
        results = [e for e in events() if e["type"] == "tool-call-result" and not e.get("is_error")]
        assert len(results) >= 2
        print("file verified, successful tool results", len(results), flush=True)
        mode = "pause"
        send("Wait for my next message.")
        assert held.wait(20)
        assert api(path + "/abort", {})["ok"]
        observe("Session aborted")
        mode = "normal"
        release.set()
        send("Reply exactly RECOVERED. Do not use tools.")
        observe("RECOVERED")
        wait_for(lambda: not api(path)["session"]["thinking"])
        api(path + "/archive", {})
        wait_for(lambda: not api(path)["session"]["active"])
        reopened = api(path + "/reopen", {})
        if reopened["sessionId"] != sid:
            api("/api/sessions/" + reopened["sessionId"] + "/archive", {})
            raise AssertionError("Reopen created another Hub session")
        assert reopened["resumed"]
        wait_for(lambda: api(path)["session"]["active"])
        send("Reply only RESUMED followed by a space and the original value from source.txt. Do not use tools.")
        observe("RESUMED " + marker)
        check_identity()
        assert sum(e["type"] == "tool-call-result" for e in events()) == len(results)
        mode = "error"
        send("Reply exactly ERROR_CASE.")
        observe("ACP_TEST_INVALID")
        if args.endpoint:
            assert len(upstream) >= 5 and all(code == 200 for code in upstream)
        print("PASS", prefix, args.agent, "live" if args.endpoint else "synthetic SSE", flush=True)
    finally:
        release.set()
        if path:
            try:
                api(path + "/archive", {})
            except (OSError, ValueError):
                pass
        for child in reversed(children):
            if child.poll() is None:
                os.killpg(child.pid, signal.SIGTERM)
                try:
                    child.wait(timeout=8)
                except subprocess.TimeoutExpired:
                    os.killpg(child.pid, signal.SIGKILL)
                    child.wait()
        server.shutdown()
        server.server_close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--agent", choices=["dsh", "kimi"], default="dsh")
    parser.add_argument("binary", type=Path, help="isolated build named hapi or hamlet")
    parser.add_argument("--entry", type=Path, help="optional Hamlet bin/hamlet.js")
    parser.add_argument("--endpoint", help="unauthenticated Chat Completions base URL, including /v1")
    parser.add_argument("--model", default="deepseek-flash")
    options = parser.parse_args()
    if not __debug__:
        parser.error("Assertions are required. Run without -O.")
    options.binary = options.binary.absolute()
    if options.entry:
        options.entry = options.entry.absolute()
    if options.binary.name not in ("hapi", "hamlet") or not shutil.which(options.agent) or not shutil.which("node"):
        parser.error("Expected hapi or hamlet plus the selected CLI and node on PATH")
    if options.endpoint:
        url = urllib.parse.urlsplit(options.endpoint)
        if url.scheme not in ("http", "https") or not url.hostname or url.username or url.query or url.fragment:
            parser.error("Use a base URL without credentials or query parameters")
    if options.entry and options.binary.name != "hamlet":
        parser.error("--entry requires the Hamlet build")
    with tempfile.TemporaryDirectory(prefix="dsh-smoke-") as tmp:
        run(options, Path(tmp))
