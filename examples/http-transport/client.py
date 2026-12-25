"""
Iris HTTP Transport: Python Client Example

Runs the full workflow over MCP's Streamable HTTP transport with the MCP Python SDK:
  1. Start Iris in HTTP mode (or use one you started)
  2. Open an MCP session: the SDK sends initialize, then repeats the session id on every request
  3. Log a trace, evaluate it and query traces with MCP tool calls
  4. Query traces and the summary through the Dashboard REST API
  5. End the session, and stop the Iris this script started with every process it launched

Prerequisites:
  pip install "mcp>=2.4,<3"  (Python 3.11 or later)
  npm install -g @iris-eval/mcp-server  (or use npx)

Usage:
  # Option A: this script starts Iris, and stops it when it ends (Ctrl+C included).
  # The Iris it starts keeps its data in ./iris-walkthrough, in the directory you run it
  # from, so the walkthrough's traces stay out of your own Iris dashboard and your own
  # database is left untouched. Delete that folder when you are done. If something already
  # answers on either port, an Iris of your own perhaps, the script stops before it starts
  # anything: the walkthrough's requests would reach that server instead.
  python examples/http-transport/client.py

  # Option B: Start Iris yourself, then run the client. Make the key once,
  # in a file, and start Iris with it in one terminal:
  openssl rand -hex 32 > iris-example.key
  IRIS_HOME=./iris-walkthrough IRIS_DB_PATH=./iris-walkthrough/iris.db IRIS_API_KEY_FILE=iris-example.key npx @iris-eval/mcp-server --transport http --port 3000 --dashboard
  # Then, from a second terminal in the same directory (the client reads the
  # key from iris-example.key, or from the file IRIS_API_KEY_FILE names):
  IRIS_ALREADY_RUNNING=1 python examples/http-transport/client.py

IRIS_PORT and IRIS_DASHBOARD_PORT choose the two ports (3000 and 6920 when unset).
"""

import asyncio
import json
import os
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import deque
from datetime import datetime, timezone
from pathlib import Path

from mcp import Client
from mcp.client.oauth import BearerAuth

# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------


def port(name: str, default: int) -> int:
    value = os.environ.get(name, str(default))
    if not value.isdigit() or not 1 <= int(value) <= 65535:
        sys.exit(f"{name} must be a port number from 1 to 65535, not {value}.")
    return int(value)


MCP_PORT = port("IRIS_PORT", 3000)
DASHBOARD_PORT = port("IRIS_DASHBOARD_PORT", 6920)
KEY_FILE = os.environ.get("IRIS_API_KEY_FILE", "iris-example.key")
# The home of the Iris this script starts: a folder of its own, beside where the script runs, never yours.
WALKTHROUGH_HOME = Path("iris-walkthrough").resolve()


def api_key() -> str:
    """The key Iris was started with, from its key file; or, when this script starts Iris, a random one."""
    if not os.environ.get("IRIS_ALREADY_RUNNING"):
        return secrets.token_hex(32)
    try:
        return Path(KEY_FILE).read_text().strip()
    except OSError:
        sys.exit(
            f"Cannot read {KEY_FILE}. Start Iris with IRIS_API_KEY_FILE={KEY_FILE} "
            "(see the top of this file) and run this client in the same directory."
        )


API_KEY = api_key()

MCP_URL = f"http://127.0.0.1:{MCP_PORT}"
DASHBOARD_URL = f"http://127.0.0.1:{DASHBOARD_PORT}"
AUTH_HEADERS = {"Authorization": f"Bearer {API_KEY}"}

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


async def call_tool(client: Client, name: str, arguments: dict) -> dict:
    """Call one Iris tool in the open session and return its result.

    The SDK sends the session id and reads the event-stream answer; Iris puts the result in structured_content.
    """
    result = await client.call_tool(name, arguments)
    if result.is_error:
        text = next((block.text for block in result.content if block.type == "text"), "")
        raise RuntimeError(f"{name} failed: {text}")
    return result.structured_content


def dashboard_get(path: str, params: dict | None = None) -> dict:
    """Make a GET request to the Iris Dashboard REST API."""
    url = f"{DASHBOARD_URL}/api/v1{path}"
    if params:
        url += "?" + urllib.parse.urlencode(params)
    with urllib.request.urlopen(urllib.request.Request(url, headers=AUTH_HEADERS), timeout=10) as resp:
        return json.load(resp)


def wait_for_server(url: str, process: "subprocess.Popen[str] | None" = None, max_attempts: int = 60) -> None:
    """Wait for a URL to respond with 200; stop at once if the Iris this script started has exited."""
    for _ in range(max_attempts):
        if process is not None and process.poll() is not None:
            raise RuntimeError(f"Iris exited (code {process.returncode}) before {url} answered")
        try:
            with urllib.request.urlopen(url, timeout=2) as resp:
                if resp.status == 200:
                    return
        except (urllib.error.URLError, ConnectionError, TimeoutError):
            pass
        time.sleep(0.5)
    raise TimeoutError(f"Server at {url} did not become ready")


def answers(port: int) -> bool:
    """Whether something already accepts connections on 127.0.0.1 at this port."""
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=1):
            return True
    except OSError:
        return False


def refuse_taken_ports() -> None:
    """Stop before starting Iris if either port already answers: the walkthrough's requests would go to that server."""
    taken = [
        f"{p} ({name})"
        for name, p in (("IRIS_PORT", MCP_PORT), ("IRIS_DASHBOARD_PORT", DASHBOARD_PORT))
        if answers(p)
    ]
    if taken:
        sys.exit(
            f"Something already answers on 127.0.0.1 at port {' and '.join(taken)}, an Iris of your own perhaps. "
            "This walkthrough would send its requests to that server, so it has started nothing. "
            "Stop that server, or choose free ports with IRIS_PORT and IRIS_DASHBOARD_PORT."
        )


def start_iris() -> "subprocess.Popen[str]":
    """Start Iris with npx, with the key made above and the walkthrough's own home and database in its environment."""
    # On Windows npx is npx.cmd, which Windows starts only by its full name.
    npx = shutil.which("npx")
    if npx is None:
        sys.exit("npx is not on PATH: install Node.js, or start Iris yourself (Option B at the top of this file).")
    # Iris gets only the key made above and the walkthrough's home and database: a key, home or
    # database it would also read from this shell is left out.
    env = {
        k: v
        for k, v in os.environ.items()
        if k.upper() not in ("IRIS_API_KEY", "IRIS_API_KEY_FILE", "IRIS_HOME", "IRIS_DB_PATH")
    }
    # In the environment, not on the command line, so a process listing never shows the key.
    env["IRIS_API_KEY"] = API_KEY
    env["IRIS_HOME"] = str(WALKTHROUGH_HOME)
    env["IRIS_DB_PATH"] = str(WALKTHROUGH_HOME / "iris.db")
    return subprocess.Popen(
        [
            npx, "@iris-eval/mcp-server",
            "--transport", "http",
            "--port", str(MCP_PORT),
            "--dashboard",
            "--dashboard-port", str(DASHBOARD_PORT),
        ],
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
        encoding="utf-8",
        errors="replace",
        # A process group of its own (outside Windows), so stop_iris reaches every process in it.
        start_new_session=os.name != "nt",
    )


def stop_iris(process: "subprocess.Popen[str]") -> None:
    """Stop the Iris this script started and every process it launched: the shell, npx and Iris itself."""
    if os.name == "nt":
        # /T stops the whole tree under the process Popen started; /F because a console process ignores a polite close.
        subprocess.run(
            ["taskkill", "/pid", str(process.pid), "/T", "/F"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
    else:
        try:
            os.killpg(process.pid, signal.SIGTERM)
            for _ in range(50):
                process.poll()  # collect npx once it exits, so only live processes keep the group
                time.sleep(0.1)
                os.killpg(process.pid, 0)
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass  # no process is left in the group
    process.wait(timeout=10)


# ---------------------------------------------------------------------------
# The workflow
# ---------------------------------------------------------------------------


async def run_workflow() -> None:
    # Every request carries the key; the SDK adds the session id once initialize has answered.
    async with Client(f"{MCP_URL}/mcp", auth=BearerAuth(API_KEY)) as client:
        server = client.server_info
        print(f"Session open with {server.name if server else 'Iris'} {server.version if server else ''}\n")

        # -------------------------------------------------------------------
        # Step 1: Log a trace
        # -------------------------------------------------------------------
        print("--- Step 1: Log a trace ---")
        now = datetime.now(timezone.utc)
        log_result = await call_tool(client, "log_trace", {
            "agent_name": "code-review-agent",
            "framework": "langchain",
            "input": "Review this pull request for security issues",
            "output": (
                "Found 2 potential SQL injection vulnerabilities in auth.ts "
                "on lines 42 and 87. The user input is concatenated directly "
                "into the query string without parameterization."
            ),
            "tool_calls": [
                {
                    "tool_name": "read_file",
                    "input": {"path": "src/auth.ts"},
                    "latency_ms": 45,
                },
                {
                    "tool_name": "search_code",
                    "input": {"query": "SQL injection"},
                    "output": {"matches": 2},
                    "latency_ms": 120,
                },
            ],
            "latency_ms": 3200,
            "token_usage": {
                "prompt_tokens": 1500,
                "completion_tokens": 800,
                "total_tokens": 2300,
            },
            "cost_usd": 0.0345,
            "metadata": {"pr_number": 42, "repo": "acme/backend"},
            "spans": [
                {
                    "name": "llm_call",
                    "kind": "LLM",
                    "status_code": "OK",
                    "start_time": now.replace(microsecond=0).isoformat(),
                    "end_time": now.isoformat(),
                    "attributes": {"model": "gpt-4o"},
                },
            ],
        })

        trace_id = log_result["trace_id"]
        print(f"Logged trace: {trace_id} (status: {log_result['status']})\n")

        # -------------------------------------------------------------------
        # Step 2: Evaluate the output (completeness)
        # -------------------------------------------------------------------
        print("--- Step 2: Evaluate output (completeness) ---")
        eval_result = await call_tool(client, "evaluate_output", {
            "output": (
                "Found 2 potential SQL injection vulnerabilities in auth.ts "
                "on lines 42 and 87. The user input is concatenated directly "
                "into the query string without parameterization."
            ),
            "eval_type": "completeness",
            "expected": "SQL injection found in auth.ts at the query concatenation on line 42",
            "input": "Review the code for security issues",
            "trace_id": trace_id,
        })

        print(f"Evaluation: id={eval_result['id']}, score={eval_result['score']}, passed={eval_result['passed']}")
        for rule in eval_result["rule_results"]:
            print(f"  {rule['ruleName']}: {rule['state']}, score {rule['score']}")
        print()

        # -------------------------------------------------------------------
        # Step 3: Evaluate with custom rules
        # -------------------------------------------------------------------
        print("--- Step 3: Evaluate with custom rules ---")
        custom_eval = await call_tool(client, "evaluate_output", {
            "output": "Found 2 potential SQL injection vulnerabilities in auth.ts on lines 42 and 87.",
            "eval_type": "custom",
            "custom_rules": [
                {
                    "name": "min_response_length",
                    "type": "min_length",
                    "config": {"length": 50},
                    "weight": 1,
                },
                {
                    "name": "mentions_file",
                    "type": "contains_keywords",
                    "config": {"keywords": ["auth.ts", "SQL injection"]},
                    "weight": 2,
                },
                {
                    "name": "no_apology",
                    "type": "regex_no_match",
                    "config": {"pattern": "I apologize|I'm sorry", "flags": "i"},
                    "weight": 1,
                },
            ],
        })

        print(f"Custom eval: score={custom_eval['score']}, passed={custom_eval['passed']}")
        for rule in custom_eval["rule_results"]:
            print(f"  {rule['ruleName']}: {rule['state']}, score {rule['score']} -- {rule['message']}")
        print()

        # -------------------------------------------------------------------
        # Step 4: Query traces via MCP
        # -------------------------------------------------------------------
        print("--- Step 4: Query traces via MCP tool ---")
        query_result = await call_tool(client, "get_traces", {
            "agent_name": "code-review-agent",
            "limit": 5,
            "sort_by": "timestamp",
            "sort_order": "desc",
        })

        print(f"Found {query_result['total']} trace(s)")
        for t in query_result["traces"]:
            print(f"  {t['trace_id']} | {t['agent_name']} | ${t.get('cost_usd', 'N/A')}")
        print()

        # -------------------------------------------------------------------
        # Step 5: Query the Dashboard REST API
        # -------------------------------------------------------------------
        print("--- Step 5: Query Dashboard REST API ---")

        # 5a. List traces
        traces = dashboard_get("/traces", {
            "agent_name": "code-review-agent",
            "limit": "5",
            "sort_by": "cost_usd",
            "sort_order": "desc",
        })
        print(f"Dashboard traces: {traces['total']} total, showing {len(traces['traces'])}")

        # 5b. Get single trace detail
        detail = dashboard_get(f"/traces/{trace_id}")
        print(
            f"Trace detail: {detail['trace']['trace_id']}, "
            f"{len(detail['spans'])} span(s), "
            f"{len(detail['evals'])} eval(s)"
        )

        # 5c. Summary metrics
        summary = dashboard_get("/summary", {"hours": "24"})
        print(
            f"Summary: {summary['total_traces']} traces, "
            f"avg latency {summary['avg_latency_ms']}ms, "
            f"${summary['total_cost_usd']} total cost, "
            f"{summary['eval_pass_rate'] * 100:.1f}% pass rate"
        )

        # 5d. Evaluations
        evals = dashboard_get("/evaluations", {"limit": "5"})
        print(f"Evaluations: {evals['total']} total")

        # 5e. Filter values
        filters = dashboard_get("/filters")
        print(
            f"Filters: agents={', '.join(filters['agent_names'])}, "
            f"frameworks={', '.join(filters['frameworks'])}"
        )

    # Leaving the block ended the session on the server (DELETE /mcp), which frees its place there at once.
    print("\nSession ended. Done!")


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------


def main() -> None:
    server_process = None
    # SIGTERM (which Windows never sends) runs the finally block below, as Ctrl+C does, and so stops
    # the Iris this script started. A client killed outright runs nothing (kill -9; on Windows
    # taskkill /F, End task or Stop-Process), and that Iris keeps running: the README's Example
    # Files section shows how to stop it by its port.
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))

    try:
        # Start Iris if not already running
        if not os.environ.get("IRIS_ALREADY_RUNNING"):
            refuse_taken_ports()
            print(f"Starting Iris in HTTP mode, with its home in {WALKTHROUGH_HOME}...")
            server_process = start_iris()
            # Iris logs to stderr: read it as it comes, so the pipe never fills, and keep the last lines to show if it stops.
            iris_log: deque = deque(maxlen=20)
            log_reader = threading.Thread(target=lambda: iris_log.extend(server_process.stderr), daemon=True)
            log_reader.start()

            print("Waiting for servers to start...")
            try:
                wait_for_server(f"{MCP_URL}/health", server_process)
                wait_for_server(f"{DASHBOARD_URL}/api/v1/health", server_process)
            except (RuntimeError, TimeoutError) as err:
                stop_iris(server_process)
                server_process = None
                log_reader.join(timeout=5)
                sys.exit(f"{err}. Iris said:\n{''.join(iris_log)}")
            print("Servers ready.\n")

        asyncio.run(run_workflow())
    finally:
        if server_process:
            stop_iris(server_process)
            print(f"Iris kept this walkthrough's data in {WALKTHROUGH_HOME}: delete that folder when you are done.")


if __name__ == "__main__":
    main()
