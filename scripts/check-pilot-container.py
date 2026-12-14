"""Exercise the Fly service contract against a local, disposable Docker volume."""
import base64
import json
from contextlib import contextmanager
from pathlib import PurePosixPath
import secrets
import subprocess
import time
import tomllib
from urllib.error import HTTPError, URLError
from urllib.request import urlopen

with open("fly.toml", "rb") as source:
    config = tomllib.load(source)
service = config["http_service"]
check, = service["checks"]
vm, = config["vm"]
mount = config["mounts"]
env = config["env"] | {
    "SHOPIFY_API_KEY": "test-key",
    "SHOPIFY_API_SECRET": "test-secret",
    "SHOPIFY_APP_URL": "https://example.com",
    "DATA_ENCRYPTION_KEY": base64.b64encode(secrets.token_bytes(32)).decode(),
}
assert service["force_https"] and service["auto_stop_machines"] == "off"
assert PurePosixPath(env["DATABASE_PATH"]).is_relative_to(mount["destination"])
assert check["method"] == "GET" and check["path"] == "/health"
assert env["PUBLIC_AI_ENABLED"] == "false"
assert config["kill_timeout"] > 20

name = "dealify-check-" + secrets.token_hex(6)
volume = name + "-data"
# Fly's dashboard launch routed HTTP to 8080 even with a different internal_port.
port = "8080"
assert str(service["internal_port"]) == port == env["PORT"], "Fly must route to the port Node listens on"
image = "dealify-pilot"
options = ["--volume", f"{volume}:{mount['destination']}", "--memory", vm["memory"],
           "--memory-swap", vm["memory"], "--cpus", str(vm["cpus"])]
for key, value in env.items():
    options.extend(["--env", f"{key}={value}"])


def docker(*args):
    return subprocess.check_output(["docker", *args], text=True).strip()


@contextmanager
def running():
    docker("run", "--detach", "--name", name, *options, "--publish", f"127.0.0.1::{port}",
           "--stop-signal", config["kill_signal"], image)
    try:
        url = "http://" + docker("port", name, port + "/tcp")
        for _ in range(30):
            try:
                with urlopen(url + check["path"], timeout=3) as response:
                    assert response.read() == b'{"status":"ready"}'
                break
            except (URLError, ConnectionError, TimeoutError):
                time.sleep(1)
        else:
            raise RuntimeError("Container did not become ready")
        yield url
        docker("stop", "--time", str(config["kill_timeout"]), name)
        assert docker("inspect", "--format", "{{.State.ExitCode}}", name) == "0"
    finally:
        docker("rm", "--force", name)


# Inspect storage only while the application is stopped, using its own encrypted store.
def record(action):
    docker("run", "--rm", *options, image, "node", "--input-type=module", "-e", """
        import { createPublicStore } from "./apps/server/src/infra/public-store.js";
        import { existsSync } from "node:fs";
        if (!existsSync(process.env.DATABASE_PATH)) throw Error("App did not create its database on the volume");
        const store = createPublicStore({
          path: process.env.DATABASE_PATH, encryptionKey: process.env.DATA_ENCRYPTION_KEY
        });
        if (process.argv[1] === "write") store.set("ci", "settings", "current", { paused: true });
        else if (store.get("ci", "settings")?.paused !== true) throw Error("Lost persisted settings");
        store.close();
    """, action)


runtime = json.loads(docker("image", "inspect", image))[0]["Config"]
assert f"PORT={port}" in runtime["Env"], "The image must default to the Fly service port"
assert f"{port}/tcp" in runtime["ExposedPorts"], "The image must expose the Fly service port"
docker("volume", "create", volume)
try:
    with running() as origin:
        try:
            urlopen(origin + "/api/app", timeout=5)
        except HTTPError as error:
            assert error.code == 401
        else:
            raise RuntimeError("Unauthenticated app request succeeded")
        with urlopen(origin + "/", timeout=5) as response:
            assert response.url == origin + "/support"
        for font in ["satoshi-variable.woff2", "fredoka-500.ttf"]:
            with urlopen(origin + "/fonts/" + font, timeout=5) as response:
                assert response.headers.get_content_type().startswith("font/") and response.read(1)
        for page in ["/support", "/privacy"]:
            with urlopen(origin + page, timeout=5) as response:
                assert b"Dealify" in response.read()
    record("write")
    with running():
        print("Replacement container became ready using the same volume")
    record("read")
    print("Encrypted settings survived replacement and graceful shutdown")
finally:
    docker("volume", "rm", volume)
