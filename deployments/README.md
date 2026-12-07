# Deployment infrastructure

This directory contains the supported production deployment surface for CCAM.
The complete operator guide is [`../DEPLOYMENT.md`](../DEPLOYMENT.md).

## Supported topology

CCAM uses SQLite and supports **one active dashboard writer per persistent
volume**. The deployment assets enforce one replica and a Recreate strategy.
HPA, active-active replicas, blue-green, and canary deployments are intentionally
not shipped while SQLite remains the persistence backend.

## Directory map

| Path | Purpose |
| --- | --- |
| `helm/agent-monitor/` | Helm 4-compatible chart with safety schema, digest support, retained PVC, Ingress/Gateway API, MCP, NetworkPolicy, and ServiceMonitor |
| `kubernetes/base/` | Restricted-PSS Kustomize base with one Recreate-managed writer |
| `kubernetes/overlays/` | Dev, staging, and production resources and namespaces |
| `kubernetes/components/` | Optional MCP, monitoring, Gateway API, and CSI snapshot layers |
| `nginx/` | Rootless Nginx edge with WebSocket support and default-blocked hooks, metrics, and MCP routes |
| `secrets/` | Ignored local secret-file contract for Compose |
| `terraform/` | Provider-neutral deployment to an existing Kubernetes cluster through the validated Helm chart |
| `scripts/` | Validation, deploy, backup, restore, rollback, health, and teardown operations |

## Validate

```bash
npm run deploy:validate
```

The gate checks Dockerfiles, Compose profiles, Nginx, Helm, Kustomize,
Terraform, dependency audits, authorship headers, and the one-writer invariant.

## Container stack

```bash
umask 077
openssl rand -hex 32 > deployments/secrets/dashboard-token
openssl rand -hex 32 > deployments/secrets/hook-token
openssl rand -hex 32 > deployments/secrets/mcp-token
openssl rand -base64 32 > deployments/secrets/grafana-admin-password
npm run docker:full:up
```

The full stack starts dashboard, authenticated MCP, rootless Nginx, Prometheus,
and Grafana. Every host port binds loopback by default.

For Compose subpath hosting, set `DASHBOARD_BASE_URL=/dashboard` in the host
`.env` (or in the mounted `/app/config/.env`). The container health check loads
the same dotenv file as the server. When enabling MCP, also set
`MCP_DASHBOARD_BASE_URL=http://agent-monitor:4820/dashboard` in the host `.env`.
For the complete stack, change `metrics_path` in
`monitoring/prometheus/prometheus-docker.yml` to `/dashboard/api/metrics`.
The edge proxy must preserve the prefix.

## Kubernetes

Create `agent-monitor-secrets` with `dashboard-token`, `hook-token`, and
`mcp-token`, then use Helm or Kustomize. Prefer immutable image tags or digests.
For Helm subpath hosting, set `config.DASHBOARD_BASE_URL` and make the Ingress path match
it (for example, both `/dashboard`). The chart adjusts health probes,
ServiceMonitor metrics, and the MCP sidecar URL, and the server injects the
prefix into prebuilt client assets at runtime. Values files using the former
`config.baseUrl` must be migrated to `config.DASHBOARD_BASE_URL`.

**Kustomize subpaths require coordinated configuration.** The manifests use
root paths by default and do not derive the other paths from the ConfigMap.
For example, a `/dashboard` deployment needs these matching overlay patches:

| Resource | Setting | Value |
| --- | --- | --- |
| Dashboard ConfigMap | `DASHBOARD_BASE_URL` | `/dashboard` |
| Ingress | `spec.rules[].http.paths[].path` | `/dashboard` |
| Dashboard Deployment | startup, readiness and liveness `httpGet.path` | `/dashboard/api/health` |
| ServiceMonitor, if enabled | `spec.endpoints[].path` | `/dashboard/api/metrics` |
| MCP sidecar, if enabled | `MCP_DASHBOARD_BASE_URL` | `http://127.0.0.1:4820/dashboard` |

The proxy must forward the prefix without stripping it. Include the external
hostname in `DASHBOARD_ALLOWED_HOSTS`. The deployment script reads the effective
prefix from the running dashboard container for its post-deployment check; the
operator must have permission to execute commands in that container. The Helm
connection test sends `Host: localhost` and uses separate test labels so it does
not inherit the dashboard pod's restricted egress policy.

```bash
REGISTRY="ghcr.io/$(gh repo view --json owner -q .owner.login)"
IMAGE_TAG="$(git rev-parse --short HEAD)"
helm upgrade --install agent-monitor deployments/helm/agent-monitor \
  --namespace agent-monitor-production \
  --create-namespace \
  --values deployments/helm/agent-monitor/values-production.yaml \
  --set image.registry= \
  --set image.repository=${REGISTRY}/claude-code-agent-monitor \
  --set image.tag=${IMAGE_TAG} \
  --atomic --wait --timeout 10m
```

## Operations

```bash
./deployments/scripts/db-backup.sh --env production \
  --namespace agent-monitor-production --output ./backups

./deployments/scripts/deploy.sh --env production --method helm \
  --registry "${REGISTRY}" --image claude-code-agent-monitor \
  --tag "${IMAGE_TAG}" --skip-build

./deployments/scripts/rollback.sh --env production --method helm \
  --namespace agent-monitor-production
```

Production deploy, restore, rollback, and teardown flows back up first and fail
closed when the backup cannot be verified.
