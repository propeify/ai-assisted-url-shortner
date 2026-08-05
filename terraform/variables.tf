variable "aws_region" {
  description = "AWS region for all resources. Single-region by design; see architecture.md §7 known limitation 1."
  type        = string
  default     = "eu-west-1"
}

variable "environment" {
  description = "Deployment environment. Drives sizing, retention and deletion protection."
  type        = string

  validation {
    # A free-form string here becomes a typo that provisions a fourth,
    # untracked environment nobody knows how to bill or decommission.
    condition     = contains(["dev", "staging", "production"], var.environment)
    error_message = "environment must be one of: dev, staging, production."
  }
}

variable "project_name" {
  description = "Name prefix for all resources."
  type        = string
  default     = "url-shortener"

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{2,20}$", var.project_name))
    error_message = "project_name must be lowercase alphanumeric with hyphens, 3-21 characters."
  }
}

# -----------------------------------------------------------------------------
# Networking
# -----------------------------------------------------------------------------
variable "vpc_cidr" {
  description = "VPC CIDR. /16 gives room for three tiers across three AZs without re-addressing later."
  type        = string
  default     = "10.0.0.0/16"

  validation {
    condition     = can(cidrnetmask(var.vpc_cidr))
    error_message = "vpc_cidr must be a valid IPv4 CIDR block."
  }
}

variable "availability_zone_count" {
  description = "Number of AZs. Three is the floor: RDS multi-AZ needs two, and the API's DoNotSchedule zone spread needs three to place three replicas."
  type        = number
  default     = 3

  validation {
    condition     = var.availability_zone_count >= 2 && var.availability_zone_count <= 4
    error_message = "availability_zone_count must be between 2 and 4."
  }
}

variable "single_nat_gateway" {
  description = "Route all private egress through one NAT gateway. Saves ~$65/AZ/month but makes that AZ a single point of failure for outbound traffic. Acceptable in dev, never in production."
  type        = bool
  default     = false
}

variable "enable_flow_logs" {
  description = "VPC flow logs to CloudWatch. The only forensic record of what talked to what after an incident."
  type        = bool
  default     = true
}

# -----------------------------------------------------------------------------
# Kubernetes
# -----------------------------------------------------------------------------
variable "kubernetes_version" {
  description = "EKS control plane minor version. Upstream supports each minor for ~14 months; staying more than two behind means an unplanned double upgrade under deadline."
  type        = string
  default     = "1.30"

  validation {
    # A patch component ("1.30.2") is accepted by the variable but rejected by
    # the EKS API — AWS owns patch versions. The error names neither.
    condition     = can(regex("^1\\.(2[7-9]|3[0-9])$", var.kubernetes_version))
    error_message = "kubernetes_version must be a minor version between 1.27 and 1.39 with no patch component, e.g. \"1.30\"."
  }
}

variable "node_instance_types" {
  description = "Instance types for the managed node group. AWS accepts a diversified list ONLY for SPOT capacity; an ON_DEMAND node group takes exactly one type and rejects more at apply time."
  type        = list(string)
  default     = ["m6i.large"]

  validation {
    condition     = length(var.node_instance_types) > 0
    error_message = "node_instance_types must not be empty."
  }
}

variable "node_capacity_type" {
  description = "ON_DEMAND or SPOT. SPOT roughly halves the node bill and introduces two-minute interruption notices; the PDB and 3-AZ spread absorb those, but a 99.95% redirect tier should not rest on reclaimable capacity."
  type        = string
  default     = "ON_DEMAND"

  validation {
    condition     = contains(["ON_DEMAND", "SPOT"], var.node_capacity_type)
    error_message = "node_capacity_type must be ON_DEMAND or SPOT."
  }
}

variable "node_group_min_size" {
  description = "Minimum nodes. Must hold the API's PDB minAvailable plus the worker plus system pods, or a node drain deadlocks."
  type        = number
  default     = 3

  validation {
    condition     = var.node_group_min_size >= 2
    error_message = "node_group_min_size must be at least 2; a single node cannot satisfy any PodDisruptionBudget during a drain."
  }
}

variable "node_group_max_size" {
  description = "Maximum nodes the cluster autoscaler may create."
  type        = number
  default     = 10

  validation {
    condition     = var.node_group_max_size >= var.node_group_min_size
    error_message = "node_group_max_size must be greater than or equal to node_group_min_size."
  }
}

variable "node_group_desired_size" {
  description = "Initial node count. Ignored on subsequent applies so Terraform does not fight the cluster autoscaler."
  type        = number
  default     = 3

  validation {
    condition     = var.node_group_desired_size >= var.node_group_min_size && var.node_group_desired_size <= var.node_group_max_size
    error_message = "node_group_desired_size must be between node_group_min_size and node_group_max_size."
  }
}

variable "cluster_endpoint_public_access_cidrs" {
  description = "CIDRs permitted to reach the EKS public API endpoint. An empty list disables public access entirely, leaving the private endpoint (VPN or bastion) as the only path. Restrict to CI runners and the office/VPN range."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for c in var.cluster_endpoint_public_access_cidrs : can(cidrnetmask(c))])
    error_message = "every entry must be a valid IPv4 CIDR block."
  }

  validation {
    condition     = !contains(var.cluster_endpoint_public_access_cidrs, "0.0.0.0/0")
    error_message = "0.0.0.0/0 publishes the Kubernetes API server to the entire internet. Use an allowlist, or an empty list for a private-only endpoint."
  }
}

# -----------------------------------------------------------------------------
# PostgreSQL
# -----------------------------------------------------------------------------
variable "postgres_version" {
  description = "PostgreSQL engine version. Pinned to a minor: auto_minor_version_upgrade is off, so upgrades are a deliberate, scheduled act rather than a surprise reboot."
  type        = string
  default     = "16.4"

  validation {
    condition     = can(regex("^1[6-9](\\.[0-9]+)?$", var.postgres_version))
    error_message = "postgres_version must be PostgreSQL 16 or newer."
  }
}

variable "db_instance_class" {
  description = "RDS instance class. Sized against connections (maxReplicas x PG_POOL_MAX) as much as against CPU."
  type        = string
  default     = "db.r6g.large"

  validation {
    condition     = can(regex("^db\\.[a-z0-9]+\\.[a-z0-9]+$", var.db_instance_class))
    error_message = "db_instance_class must look like db.<family>.<size>, e.g. db.r6g.xlarge."
  }
}

variable "db_allocated_storage_gb" {
  description = "Initial storage. gp3 with autoscaling headroom above this."
  type        = number
  default     = 100

  validation {
    condition     = var.db_allocated_storage_gb >= 20
    error_message = "db_allocated_storage_gb must be at least 20; below that gp3 drops to a lower baseline IOPS tier without saying so."
  }
}

variable "db_max_allocated_storage_gb" {
  description = "Storage autoscaling ceiling. Unbounded growth is a billing incident; hitting the ceiling with no alert is an outage. Both are alarmed."
  type        = number
  default     = 1000

  validation {
    condition     = var.db_max_allocated_storage_gb > var.db_allocated_storage_gb
    error_message = "db_max_allocated_storage_gb must exceed db_allocated_storage_gb, or RDS disables storage autoscaling entirely."
  }
}

variable "db_skip_final_snapshot" {
  description = "Skip the snapshot taken on destroy. Forced to false in production regardless of this value, because a typo here makes a destroy irreversible."
  type        = bool
  default     = false
}

variable "db_connection_alarm_threshold" {
  description = "DatabaseConnections value that raises an alarm. Keep below the instance class's max_connections with headroom for the migration job and a break-glass session."
  type        = number
  default     = 700

  validation {
    condition     = var.db_connection_alarm_threshold > 0
    error_message = "db_connection_alarm_threshold must be positive."
  }
}

variable "db_multi_az" {
  description = "Synchronous standby in a second AZ. This is what makes the 30-minute RTO achievable — a single-AZ restore-from-snapshot takes hours at 100M rows."
  type        = bool
  default     = true
}

variable "db_backup_retention_days" {
  description = "Automated backup retention. Also enables point-in-time recovery, which is what actually delivers the 5-minute RPO."
  type        = number
  default     = 14

  validation {
    # 0 disables automated backups AND point-in-time recovery entirely, which
    # would silently discard the RPO requirement.
    condition     = var.db_backup_retention_days >= 7
    error_message = "db_backup_retention_days must be at least 7. Retention below that cannot satisfy the documented RPO."
  }
}

variable "db_deletion_protection" {
  description = "Refuse to destroy the database. The single most valuable line in this file."
  type        = bool
  default     = true
}

# -----------------------------------------------------------------------------
# Redis
# -----------------------------------------------------------------------------
variable "redis_version" {
  description = "ElastiCache Redis engine version. 7 or newer: in-transit encryption with an AUTH token is accepted and silently ignored on older engines."
  type        = string
  default     = "7.1"

  validation {
    condition     = can(regex("^([7-9]|[1-9][0-9])(\\.[0-9]+)?$", var.redis_version))
    error_message = "redis_version must be Redis 7 or newer."
  }
}

variable "redis_node_type" {
  description = "ElastiCache node type. Sized by working set, not throughput: the hot-link cache is small and the LRU in each pod absorbs the hottest keys already."
  type        = string
  default     = "cache.r7g.large"

  validation {
    condition     = can(regex("^cache\\.[a-z0-9]+\\.[a-z0-9]+$", var.redis_node_type))
    error_message = "redis_node_type must look like cache.<family>.<size>, e.g. cache.r6g.large."
  }
}

# NOTE: named redis_replicas, not redis_replica_count, because
# infrastructure/environments/production/terraform.tfvars sets that name.
# Terraform fails a plan on a value assigned to an undeclared variable, so the
# two names are a hard contract rather than a style preference.
variable "redis_replicas" {
  description = "Read replicas alongside the primary. 1 or more enables automatic failover; 0 makes a node loss a full cache flush and a cold-start latency spike on the Tier 0 redirect path."
  type        = number
  default     = 1

  validation {
    condition     = var.redis_replicas >= 0 && var.redis_replicas <= 5
    error_message = "redis_replicas must be between 0 and 5."
  }
}

variable "redis_automatic_failover" {
  description = "Promote a replica on primary failure. Losing Redis is survivable (the app falls through to Postgres) but slow, so failover is still worth having."
  type        = bool
  default     = true
}

# -----------------------------------------------------------------------------
# Application
# -----------------------------------------------------------------------------
variable "app_namespace" {
  description = "Kubernetes namespace the workload runs in. Surfaced in outputs so the ExternalSecret and the chart's release namespace cannot drift apart."
  type        = string
  default     = "url-shortener"

  validation {
    condition     = can(regex("^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$", var.app_namespace))
    error_message = "app_namespace must be a valid RFC 1123 DNS label."
  }
}

variable "external_secrets_namespace" {
  description = "Namespace the External Secrets Operator runs in. Its service account is the ONLY principal permitted to read the Secrets Manager entry, so this is a security boundary rather than a layout detail."
  type        = string
  default     = "external-secrets"

  validation {
    condition     = can(regex("^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$", var.external_secrets_namespace))
    error_message = "external_secrets_namespace must be a valid RFC 1123 DNS label."
  }
}

variable "secret_rotation_version" {
  description = "Rotation counter for every generated credential — the RDS master password, the Redis AUTH token, API_KEY_HASH_PEPPER and VISITOR_HASH_SECRET. Bumping it regenerates them on the next apply. Rotating the pepper invalidates every API key ever issued, so this must only ever move deliberately."
  type        = string
  default     = "1"
}

variable "shortener_base_url" {
  description = "Public origin for generated short links. Written into Secrets Manager alongside the credentials so one source of truth serves both."
  type        = string
  default     = "https://s.example.com"

  validation {
    # http:// here would be published in every short link the service returns,
    # and no amount of edge configuration walks that back once links exist.
    condition     = can(regex("^https://[a-z0-9.-]+(:[0-9]+)?$", var.shortener_base_url))
    error_message = "shortener_base_url must be an https:// origin with no trailing slash and no path."
  }
}

variable "alarm_email" {
  description = "Address subscribed to the SNS alarm topic. Empty disables the subscription; the topic is still created so alarms have somewhere to publish."
  type        = string
  default     = ""

  validation {
    condition     = var.alarm_email == "" || can(regex("^[^@[:space:]]+@[^@[:space:]]+\\.[a-z]{2,}$", var.alarm_email))
    error_message = "alarm_email must be empty or a valid email address; SNS silently never confirms a malformed subscription."
  }
}
