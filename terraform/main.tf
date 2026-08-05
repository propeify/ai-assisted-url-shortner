# =============================================================================
# Root module.
#
# ORCHESTRATOR CHOICE: EKS, not ECS.
#
# Justification, because this is the one genuinely contestable decision here:
#
#   The application's operational behaviour is already expressed in Kubernetes
#   primitives, and those primitives are not decorative. The graceful shutdown
#   depends on preStop + terminationGracePeriodSeconds sequencing. The Tier 0
#   availability target depends on a PodDisruptionBudget surviving node drains.
#   The separation of /live from /ready — the thing that stops a Postgres blip
#   killing every healthy replica — depends on having independent liveness and
#   readiness probes.
#
#   ECS gives one health check per container, no PDB equivalent, and no
#   zone-spread constraint with the same guarantees. Re-expressing this design
#   on ECS would mean weakening it, and the kubernetes/ deliverable would then
#   describe a system nobody runs.
#
#   ECS would be the better answer for a team without Kubernetes operational
#   experience: it is materially cheaper to run and has no control-plane
#   upgrade treadmill. That is a real trade-off and this is not a free win —
#   EKS costs ~$73/month for the control plane alone and buys a recurring
#   upgrade obligation. The decision is driven by the reliability requirements,
#   not by preference.
# =============================================================================

data "aws_caller_identity" "current" {}

data "aws_partition" "current" {}

data "aws_availability_zones" "available" {
  state = "available"

  filter {
    # Local Zones and Wavelength zones appear here and support neither RDS
    # multi-AZ nor EKS managed node groups. Filtering them out prevents a plan
    # that succeeds and an apply that fails on the third subnet.
    name   = "opt-in-status"
    values = ["opt-in-not-required"]
  }
}

locals {
  name = "${var.project_name}-${var.environment}"

  azs = slice(
    data.aws_availability_zones.available.names,
    0,
    var.availability_zone_count
  )

  # Three tiers, /20 each per AZ, carved deterministically from the VPC CIDR.
  # Computed rather than hand-listed so changing var.vpc_cidr does not require
  # editing nine hard-coded subnet CIDRs and getting one of them wrong.
  #
  #   public  10.0.0.0/20,  10.0.16.0/20, 10.0.32.0/20   — NAT, ALB
  #   private 10.0.48.0/20, 10.0.64.0/20, 10.0.80.0/20   — EKS nodes
  #   data    10.0.96.0/20, 10.0.112.0/20, 10.0.128.0/20 — RDS, ElastiCache
  public_subnet_cidrs  = [for i in range(var.availability_zone_count) : cidrsubnet(var.vpc_cidr, 4, i)]
  private_subnet_cidrs = [for i in range(var.availability_zone_count) : cidrsubnet(var.vpc_cidr, 4, i + var.availability_zone_count)]
  data_subnet_cidrs    = [for i in range(var.availability_zone_count) : cidrsubnet(var.vpc_cidr, 4, i + (2 * var.availability_zone_count))]

  is_production = var.environment == "production"

  # Must match secrets.externalSecrets.remoteSecretName in the Helm values
  # (kubernetes/helm/url-shortener/values*.yaml). The two sides are a contract:
  # a mismatch produces an ExternalSecret that never syncs and pods that
  # CrashLoopBackOff on a config-validation error naming neither.
  app_secret_name = "${var.project_name}/${var.environment}/app"

  tags = {
    Project     = var.project_name
    Environment = var.environment
  }
}

# -----------------------------------------------------------------------------
# Network
# -----------------------------------------------------------------------------
module "vpc" {
  source = "./modules/vpc"

  name                 = local.name
  vpc_cidr             = var.vpc_cidr
  availability_zones   = local.azs
  public_subnet_cidrs  = local.public_subnet_cidrs
  private_subnet_cidrs = local.private_subnet_cidrs
  data_subnet_cidrs    = local.data_subnet_cidrs

  # Production always gets one NAT gateway per AZ. Sharing one across three AZs
  # means an AZ failure takes out egress for the other two — turning a
  # one-third capacity loss into a total one.
  single_nat_gateway = local.is_production ? false : var.single_nat_gateway
  enable_flow_logs   = var.enable_flow_logs

  # EKS discovers subnets by tag. Without these the load balancer controller
  # provisions nothing and the failure message names neither the tag nor the
  # subnet.
  cluster_name = local.name

  tags = local.tags
}

# -----------------------------------------------------------------------------
# Customer-managed KMS key.
#
# Declared at the root, not inside a module, because RDS, ElastiCache, EKS
# envelope encryption, SNS and Secrets Manager all need the same key. Putting
# it in the secrets module would make secrets a dependency of eks while eks is
# already a dependency of secrets (via the OIDC provider) — a cycle Terraform
# rejects at plan time.
#
# Customer-managed rather than the AWS-managed default so the key policy is
# ours: revoking it is a usable break-glass control, and its use is auditable
# in CloudTrail per-caller.
# -----------------------------------------------------------------------------
data "aws_iam_policy_document" "kms" {
  # Without this statement the key is unmanageable: IAM policies alone cannot
  # grant access to a KMS key, so a key whose policy omits the account root can
  # only be recovered through AWS Support.
  statement {
    sid    = "DelegateToAccountIAM"
    effect = "Allow"

    principals {
      type        = "AWS"
      identifiers = ["arn:${data.aws_partition.current.partition}:iam::${data.aws_caller_identity.current.account_id}:root"]
    }

    actions   = ["kms:*"]
    resources = ["*"]
  }

  # CloudWatch publishes alarm notifications to SNS under its own service
  # principal, not under the caller's identity. With the default key policy the
  # topic is created, the alarms are created, the apply succeeds — and every
  # alarm notification fails with KMSAccessDenied, silently, forever. The first
  # symptom is an outage nobody was paged for.
  statement {
    sid    = "AllowCloudWatchAlarmsToPublishToEncryptedTopic"
    effect = "Allow"

    principals {
      type        = "Service"
      identifiers = ["cloudwatch.amazonaws.com"]
    }

    actions = [
      "kms:Decrypt",
      "kms:GenerateDataKey*",
    ]
    resources = ["*"]
  }
}

resource "aws_kms_key" "main" {
  description = "${local.name} — RDS, ElastiCache, Secrets Manager, EKS secrets envelope"

  policy = data.aws_iam_policy_document.kms.json

  # Rotation is free and removes the "when did we last rotate" question
  # entirely. Old ciphertext stays decryptable, so it is non-breaking.
  enable_key_rotation = true

  # 30 days in production: an accidental key deletion destroys every encrypted
  # backup with it, and the window is the only chance to notice. 7 in dev,
  # because a stuck pending-deletion key blocks re-creating the stack.
  deletion_window_in_days = local.is_production ? 30 : 7

  tags = local.tags
}

resource "aws_kms_alias" "main" {
  name          = "alias/${local.name}"
  target_key_id = aws_kms_key.main.key_id
}

# -----------------------------------------------------------------------------
# Secrets — created before the datastores that populate them.
# -----------------------------------------------------------------------------
module "secrets" {
  source = "./modules/secrets"

  name        = local.name
  secret_name = local.app_secret_name
  kms_key_arn = aws_kms_key.main.arn

  # Generated here, never typed by a human and never committed. The value
  # lands in Terraform state (which is why the state bucket is encrypted) and
  # in Secrets Manager, and nowhere else.
  create_db_password = true

  # Application secrets with no external source of truth. Rotating these is a
  # deliberate operation: rotating the pepper invalidates every issued API key.
  application_secret_keys = [
    "API_KEY_HASH_PEPPER",
    "VISITOR_HASH_SECRET",
  ]

  # Bumping this is the ONLY way to regenerate the values above. Rotation is
  # therefore never a side effect of an unrelated apply.
  rotation_version = var.secret_rotation_version

  # Non-zero in production so a mistaken destroy is recoverable; 0 elsewhere
  # because a secret pending deletion still owns its name, and a scratch
  # environment that cannot be re-created for seven days is unusable.
  recovery_window_in_days = local.is_production ? 30 : 0

  # The namespace/service-account pair permitted to assume the read role.
  # Scoped this tightly because a role assumable from any pod in the cluster is
  # equivalent to no scoping at all.
  eks_oidc_provider_arn = module.eks.oidc_provider_arn
  eks_oidc_provider_url = module.eks.oidc_provider_url
  service_account_refs = [
    "system:serviceaccount:${var.external_secrets_namespace}:external-secrets",
  ]

  tags = local.tags
}

# -----------------------------------------------------------------------------
# PostgreSQL — system of record
# -----------------------------------------------------------------------------
module "rds" {
  source = "./modules/rds"

  name       = local.name
  vpc_id     = module.vpc.vpc_id
  subnet_ids = module.vpc.data_subnet_ids

  # Only the EKS node security group may reach 5432. Not the VPC CIDR: a
  # bastion or a stray Lambda in a private subnet should not have a path to the
  # database by default.
  allowed_security_group_ids = [module.eks.node_security_group_id]

  engine_version          = var.postgres_version
  instance_class          = var.db_instance_class
  allocated_storage       = var.db_allocated_storage_gb
  max_allocated_storage   = var.db_max_allocated_storage_gb
  multi_az                = local.is_production ? true : var.db_multi_az
  backup_retention_period = var.db_backup_retention_days
  deletion_protection     = local.is_production ? true : var.db_deletion_protection

  # A final snapshot is skipped only where losing the data outright is the
  # intended outcome. Production is forced regardless of what a tfvars file
  # says: a typo there would otherwise make `terraform destroy` unrecoverable.
  skip_final_snapshot = local.is_production ? false : var.db_skip_final_snapshot

  # Alarm below the instance class's max_connections, leaving room for the
  # migration job and one break-glass session.
  connection_alarm_threshold = var.db_connection_alarm_threshold

  database_name   = "urlshortener"
  master_username = "urlshortener"
  master_password = module.secrets.db_password

  kms_key_arn   = aws_kms_key.main.arn
  sns_topic_arn = aws_sns_topic.alarms.arn

  tags = local.tags
}

# -----------------------------------------------------------------------------
# Redis — cache and rate-limit counters, explicitly not a system of record
# -----------------------------------------------------------------------------
module "elasticache" {
  source = "./modules/elasticache"

  name       = local.name
  vpc_id     = module.vpc.vpc_id
  subnet_ids = module.vpc.data_subnet_ids

  allowed_security_group_ids = [module.eks.node_security_group_id]

  engine_version = var.redis_version
  node_type      = var.redis_node_type
  replica_count  = var.redis_replicas
  # Reconciled inside the module: failover is forced off when replica_count is
  # 0, because there is nothing to promote and the API rejects the combination.
  automatic_failover = var.redis_automatic_failover

  auth_token_version = var.secret_rotation_version

  kms_key_arn   = aws_kms_key.main.arn
  sns_topic_arn = aws_sns_topic.alarms.arn

  tags = local.tags
}

# -----------------------------------------------------------------------------
# EKS
# -----------------------------------------------------------------------------
module "eks" {
  source = "./modules/eks"

  name               = local.name
  kubernetes_version = var.kubernetes_version

  vpc_id = module.vpc.vpc_id
  # Nodes go in private subnets. A node with a public IP is directly reachable
  # from the internet and depends entirely on security groups being right.
  subnet_ids = module.vpc.private_subnet_ids

  instance_types = var.node_instance_types
  capacity_type  = var.node_capacity_type
  min_size       = var.node_group_min_size
  max_size       = var.node_group_max_size
  desired_size   = var.node_group_desired_size

  # Empty list disables public access to the API server entirely (private-only,
  # reachable via VPN or a bastion). Any value here is an allowlist, never
  # 0.0.0.0/0 in production.
  endpoint_public_access_cidrs = var.cluster_endpoint_public_access_cidrs

  kms_key_arn = aws_kms_key.main.arn

  tags = local.tags
}

# -----------------------------------------------------------------------------
# Connection strings, assembled once the datastores exist.
#
# Written into Secrets Manager rather than passed through Helm values, so that
# no credential ever appears in a values file, a CI log, or `helm get values`.
#
# Deliberately NOT `ignore_changes = [secret_string]`. Ignoring it would freeze
# the secret at its first-ever value, so an RDS endpoint change (an instance
# replacement, a restore under the RTO procedure) would leave every pod dialling
# a host that no longer exists — with Terraform reporting no drift. Rotation is
# handled instead by var.secret_rotation_version, which regenerates the
# generated values on purpose and leaves the derived URLs correct.
# -----------------------------------------------------------------------------
resource "aws_secretsmanager_secret_version" "app" {
  secret_id = module.secrets.application_secret_id

  secret_string = jsonencode({
    API_KEY_HASH_PEPPER = module.secrets.application_secret_values["API_KEY_HASH_PEPPER"]
    VISITOR_HASH_SECRET = module.secrets.application_secret_values["VISITOR_HASH_SECRET"]
    POSTGRES_PASSWORD   = module.secrets.db_password

    # sslmode=require, not `prefer`. `prefer` silently falls back to plaintext
    # if the TLS handshake fails, which is exactly the case you need to catch.
    DATABASE_URL = format(
      "postgresql://%s:%s@%s:%d/%s?sslmode=require",
      module.rds.master_username,
      urlencode(module.secrets.db_password),
      module.rds.endpoint_address,
      module.rds.port,
      module.rds.database_name,
    )

    # rediss:// — in-transit encryption is enabled on the replication group, so
    # a plain redis:// URL would fail to connect rather than downgrade. That is
    # the desired failure mode.
    REDIS_URL      = format("rediss://%s:%d", module.elasticache.primary_endpoint_address, module.elasticache.port)
    REDIS_PASSWORD = module.elasticache.auth_token

    SHORTENER_BASE_URL = var.shortener_base_url
  })
}

# -----------------------------------------------------------------------------
# Alerting
# -----------------------------------------------------------------------------
resource "aws_sns_topic" "alarms" {
  name              = "${local.name}-alarms"
  kms_master_key_id = aws_kms_key.main.arn

  tags = local.tags
}

resource "aws_sns_topic_subscription" "alarms_email" {
  # Created only when an address is supplied. An unsubscribed topic still gives
  # alarms somewhere to publish, so CloudWatch alarms remain valid.
  count = var.alarm_email == "" ? 0 : 1

  topic_arn = aws_sns_topic.alarms.arn
  protocol  = "email"
  endpoint  = var.alarm_email
}
