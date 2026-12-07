/**
 * @file Exercises container health probes and Helm connection tests against a subpath server.
 * @author Son Nguyen <hoangson091104@gmail.com>
 */
const { after, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const yaml = require("js-yaml");

const testData = fs.mkdtempSync(path.join(os.tmpdir(), "ccam-deployment-subpaths-"));
process.env.DASHBOARD_DATA_DIR = testData;
const { createApp } = require("../index");
after(() => {
  require("../db").db.close();
  fs.rmSync(testData, { recursive: true, force: true });
});

const root = path.resolve(__dirname, "../..");

async function run(command, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, options);
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, output }));
  });
}

async function withServer(prefix, callback) {
  const previous = process.env.DASHBOARD_BASE_URL;
  process.env.DASHBOARD_BASE_URL = prefix;
  const server = http.createServer(createApp());
  try {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    await callback(server.address().port);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    if (previous === undefined) delete process.env.DASHBOARD_BASE_URL;
    else process.env.DASHBOARD_BASE_URL = previous;
  }
}

for (const prefix of ["", "/dashboard"]) {
  it(`runs the Compose health command with dotenv prefix ${JSON.stringify(prefix)}`, async () => {
    const compose = yaml.load(fs.readFileSync(path.join(root, "docker-compose.yml"), "utf8"));
    const command = compose.services["agent-monitor"].healthcheck.test;
    assert.deepEqual(command.slice(0, 3), ["CMD", "node", "-e"]);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ccam-compose-health-"));
    const envPath = path.join(tmp, ".env");
    fs.writeFileSync(envPath, `DASHBOARD_BASE_URL=${prefix}\n`);
    try {
      await withServer(prefix, async (port) => {
        // Keep the shipped command intact; redirect only its container port to
        // this test server's ephemeral port, preserving the requested path.
        const redirect = `const realFetch = global.fetch; global.fetch = (input, init) => {
          const url = new URL(input); url.port = ${port}; return realFetch(url, init);
        };\n`;
        const env = { ...process.env, DASHBOARD_ENV_PATH: envPath };
        delete env.DASHBOARD_BASE_URL;
        const result = await run(process.execPath, ["-e", redirect + command[3]], {
          cwd: root,
          env,
        });
        assert.equal(
          result.code,
          0,
          result.output || "Compose reported a healthy server as unhealthy"
        );
      });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
}

const hasHelm = spawnSync("helm", ["version", "--short"], { encoding: "utf8" }).status === 0;
it(
  "renders a Helm connection test allowed by the chart's Host guard and network policy",
  {
    skip: !hasHelm,
  },
  async () => {
    const rendered = spawnSync(
      "helm",
      [
        "template",
        "review",
        "deployments/helm/agent-monitor",
        "--set",
        "config.DASHBOARD_BASE_URL=dashboard/",
      ],
      { cwd: root, encoding: "utf8" }
    );
    assert.equal(rendered.status, 0, rendered.stderr);
    const resources = yaml.loadAll(rendered.stdout);
    const pod = resources.find((resource) => resource?.kind === "Pod");
    const policy = resources.find((resource) => resource?.kind === "NetworkPolicy");
    const selected = Object.entries(policy.spec.podSelector.matchLabels).every(
      ([key, value]) => pod.metadata.labels[key] === value
    );
    assert.equal(
      selected,
      false,
      "The test pod must not inherit dashboard-only egress restrictions"
    );
    const args = pod.spec.containers[0].args;
    const target = new URL(args.at(-1));
    assert.equal(target.pathname, "/dashboard/api/health");
    const header = args.find((arg) => arg.startsWith("--header="));
    await withServer("/dashboard", async (port) => {
      const status = await new Promise((resolve, reject) => {
        const request = http.get(
          {
            host: "127.0.0.1",
            port,
            path: target.pathname,
            headers: { Host: header ? header.slice("--header=Host: ".length) : target.host },
          },
          (response) => {
            response.resume();
            resolve(response.statusCode);
          }
        );
        request.on("error", reject);
      });
      assert.equal(status, 200);
    });
  }
);

for (const token of ["", "health-test-token"]) {
  it(
    `runs the shell health check ${token ? "with" : "without"} a bearer token`,
    {
      skip: process.platform === "win32",
    },
    async () => {
      const server = http.createServer((request, response) => {
        const authorized =
          request.headers.authorization === (token ? `Bearer ${token}` : undefined);
        response.writeHead(request.url === "/dashboard/api/health" && authorized ? 200 : 403);
        response.end('{"status":"ok"}');
      });
      try {
        await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
        const result = await run(
          "bash",
          [
            "deployments/scripts/health-check.sh",
            "--url",
            `http://127.0.0.1:${server.address().port}/dashboard`,
            "--retries",
            "1",
            "--no-websocket",
          ],
          { cwd: root, env: { ...process.env, DASHBOARD_TOKEN: token, DASHBOARD_TOKEN_FILE: "" } }
        );
        assert.equal(result.code, 0, result.output);
      } finally {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
      }
    }
  );
}
