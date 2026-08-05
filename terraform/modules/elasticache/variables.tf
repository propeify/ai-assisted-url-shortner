variable "name" {
  description = "Name prefix. \"-redis\" is appended to form the replication group id."
  type        = string

  validation {
    # Replication group ids are capped at 40 characters, and "-redis" costs 6.
    # Exceeding it fails at apply, after the subnet and parameter groups exist.
    condition     = can(regex("^[a-z][a-z0-9-]{2,33}$", var.name))
    error_message = "name must start with a letter, contain only lowercase letters, digits and hyphens, and be at most 34 characters (the replication group id adds \"-redis\" and ElastiCache caps ids at 40)."
  }
}

variable "vpc_id" {
  description = "VPC the security group is created in."
  type        = string
}

variable "subnet_ids" {
  description = "Data-tier subnet ids. At least two AZs, or automatic failover has nowhere to promote to."
  type        = list(string)

  validation {
    condition     = length(var.subnet_ids) >= 2
    error_message = "subnet_ids must contain at least 2 subnets in different AZs."
  }
}

variable "allowed_security_group_ids" {
  description = "Security groups permitted to reach port 6379."
  type        = list(string)

  validation {
    condition     = length(var.allowed_security_group_ids) > 0
    error_message = "allowed_security_group_ids must not be empty; an unreachable cache degrades every redirect to a PostgreSQL read and the cause is not obvious."
  }
}

variable "engine_version" {
  description = "Redis engine version. The major component drives the parameter group family."
  type        = string

  validation {
    # In-transit encryption with an AUTH token requires Redis 6 or newer. On
    # anything older the arguments are accepted and quietly ignored.
    condition     = can(regex("^([7-9]|[1-9][0-9])(\\.[0-9]+)?$", var.engine_version))
    error_message = "engine_version must be Redis 7 or newer."
  }
}

variable "node_type" {
  description = "Node type. Sized by working set rather than throughput: the hot-link set is small and each pod's in-process LRU already absorbs the hottest keys."
  type        = string

  validation {
    condition     = can(regex("^cache\\.[a-z0-9]+\\.[a-z0-9]+$", var.node_type))
    error_message = "node_type must look like cache.<family>.<size>, e.g. cache.r6g.large."
  }
}

variable "replica_count" {
  description = "Read replicas alongside the primary. 0 means a node loss is a full cache flush and a cold-start latency spike on the Tier 0 path."
  type        = number

  validation {
    condition     = var.replica_count >= 0 && var.replica_count <= 5
    error_message = "replica_count must be between 0 and 5."
  }
}

variable "automatic_failover" {
  description = "Promote a replica when the primary fails. Silently downgraded to false when replica_count is 0, because there is nothing to promote."
  type        = bool
  default     = true
}

variable "kms_key_arn" {
  description = "Customer-managed KMS key for at-rest encryption. Passed in from the root module; this module never creates or looks up a key."
  type        = string
}

variable "sns_topic_arn" {
  description = "SNS topic for CloudWatch alarms and ElastiCache event notifications."
  type        = string
}

variable "auth_token_version" {
  description = "Rotation counter for the AUTH token. Changing it regenerates the token on the next apply, which is a deliberate windowed operation because clients must reconnect."
  type        = string
  default     = "1"
}

variable "snapshot_retention_days" {
  description = "Days of daily snapshots. Low on purpose: nothing here is a source of truth, so snapshots serve cache warming after a replacement, not recovery."
  type        = number
  default     = 1

  validation {
    condition     = var.snapshot_retention_days >= 0 && var.snapshot_retention_days <= 35
    error_message = "snapshot_retention_days must be between 0 and 35."
  }
}

variable "snapshot_window" {
  description = "UTC window for the daily snapshot."
  type        = string
  default     = "03:00-04:00"
}

variable "maintenance_window" {
  description = "UTC maintenance window. Must not overlap snapshot_window."
  type        = string
  default     = "sun:05:00-sun:06:00"
}

variable "log_retention_days" {
  description = "CloudWatch retention for the slow and engine logs."
  type        = number
  default     = 14
}

variable "eviction_alarm_threshold" {
  description = "Evictions summed over 5 minutes that raise an alarm. Some eviction is normal for an LRU cache; sustained eviction means the working set no longer fits."
  type        = number
  default     = 1000
}

variable "apply_immediately" {
  description = "Apply modifications outside the maintenance window. True can force a failover during business hours."
  type        = bool
  default     = false
}

variable "tags" {
  description = "Tags applied to every resource in this module."
  type        = map(string)
  default     = {}
}
