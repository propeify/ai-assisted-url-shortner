# Infrastructure

Four directories can plausibly hold infrastructure-as-code. Each has one job,
so no file has an ambiguous home:

| Directory | Holds | Answers |
|---|---|---|
| `docker/` | Dockerfiles, nginx config, entrypoints | "How is one process packaged?" |
| `kubernetes/` | Manifests + Helm chart | "What is the runtime topology?" |
| `terraform/` | Cloud resources — VPC, RDS, ElastiCache, DNS | "What does the cloud provision?" |
| `infrastructure/` | Per-environment composition | "What differs between dev, staging and production?" |

`infrastructure/` holds **only** the values that vary by environment. Anything
identical across environments belongs in the module or chart it configures —
duplicating it here is how the environments silently drift.

## Environments

| | dev | staging | production |
|---|---|---|---|
| Replicas | 1 | 2 | 3+ (HPA) |
| Postgres | container | RDS single-AZ | RDS multi-AZ |
| Redis | container | ElastiCache 1 node | ElastiCache replicated |
| Secrets | `.env` | Secrets Manager | Secrets Manager + rotation |
| `SSRF_BLOCK_PRIVATE_NETWORKS` | may be false | **true** | **true** (validator enforces) |
| `LOG_PRETTY` | true | false | false (validator enforces) |

Two of those rows are enforced at boot by `backend/src/config/env.ts`, not by
convention: production **refuses to start** with the SSRF guard disabled or
pretty logging on.

## Deploy

```bash
helm upgrade --install url-shortener kubernetes/helm/url-shortener \
  -f infrastructure/environments/<env>/values.yaml --namespace url-shortener

terraform -chdir=terraform apply \
  -var-file=../infrastructure/environments/<env>/terraform.tfvars
```

Secrets are never in these files. `values.yaml` references a Secret by name;
the Secret is created out-of-band or by External Secrets Operator.
