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
  description = "EKS control plane version. Upstream supports each minor for ~14 months; staying more than two behind means an unplanned double upgrade under deadline."
  type        = string
  default     = "1.30"
}

variable "node_instance_types" {
  description = "Instance types for the managed node group. Multiple types widen the pool the autoscaler can draw from when one type is capacity-constrained in an AZ."
  type        = list(string)
  default     = ["m6i.large", "m6a.large", "m5.large"]
}

variable "node_group_min_size" {
  description = "Minimum nodes. Must hold the API's PDB minAvailable plus the worker plus system pods, or a node drain deadlocks."
  type        = number
  default     = 3
}

variable "node_group_max_size" {
  description = "Maximum nodes."
  type        = number
  default     = 10
}

variable "node_group_desired_size" {
  description = "Initial node count. Ignored on subsequent applies so Terraform does not fight the cluster autoscaler."
  type        = number
  default     = 3
}

variable "cluster_endpoint_public_access_cidrs" {
  description = "CIDRs permitted to reach the EKS public API endpoint. 0.0.0.0/0 exposes the control plane to the internet; restrict to CI runners and the office/VPN range."
  type        = list(string)
  default     = []
}

# -----------------------------------------------------------------------------
# PostgreSQL
# -----------------------------------------------------------------------------
variable "postgres_version" {
  description = "PostgreSQL engine version. Pinned to a minor: auto_minor_version_upgrade is off, so upgrades are a deliberate, scheduled act rather than a surprise reboot."
  type        = string
  default     = "16.4"
}

variable "db_instance_class" {
  description = "RDS instance class. Sized against connections (maxReplicas x PG_POOL_MAX) as much as against CPU."
  type        = string
  default     = "db.r6g.large"
}

variable "db_allocated_storage_gb" {
  description = "Initial storage. gp3 with autoscaling headroom above this."
  type        = number
  default     = 100
}

variable "db_max_allocated_storage_gb" {
  description = "Storage autoscaling ceiling. Unbounded growth is a billing incident; hitting the ceiling with no alert is an outage. Both are alarmed."
  type        = number
  default     = 1000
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
  description = "ElastiCache Redis engine version."
  type        = string
  default     = "7.1"
}

variable "redis_node_type" {
  description = "ElastiCache node type. Sized by working set, not throughput: the hot-link cache is small and the LRU in each pod absorbs the hottest keys already."
  type        = string
  default     = "cache.r7g.large"
}

variable "redis_replica_count" {
  description = "Read replicas per shard. 1 enables automatic failover; 0 makes a node loss a full cache flush."
  type        = number
  default     = 1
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
  description = "Kubernetes namespace the workload runs in. Used to scope the IRSA trust policy for External Secrets."
  type        = string
  default     = "url-shortener"
}

variable "shortener_base_url" {
  description = "Public origin for generated short links. Written into Secrets Manager alongside the credentials so one source of truth serves both."
  type        = string
  default     = "https://s.example.com"
}

variable "alarm_email" {
  description = "Address subscribed to the SNS alarm topic. Empty disables the subscription; the topic is still created so alarms have somewhere to publish."
  type        = string
  default     = ""
}
