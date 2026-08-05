# =============================================================================
# Redis — cache and rate-limit counters. Explicitly NOT a system of record.
#
# Everything in here can be lost without data loss: the redirect path falls
# through to PostgreSQL via a circuit breaker, and the rate limiter fails open.
# That is why this module has no backup retention worth the name and why the
# application's readiness probe deliberately does not check it.
#
# Like the rds module, every cross-cutting dependency arrives as an input. This
# module references no other module.
# =============================================================================

terraform {
  required_version = "~> 1.9"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.60"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.6"
    }
  }
}

locals {
  engine_major = split(".", var.engine_version)[0]
  family       = "redis${local.engine_major}"

  # Automatic failover requires at least one replica to promote. Requesting
  # failover on a single-node group is rejected by the API at apply time, so
  # the two settings are reconciled here rather than left to the caller to get
  # right in three separate tfvars files.
  failover_enabled = var.automatic_failover && var.replica_count > 0
}

# -----------------------------------------------------------------------------
# Reachability
# -----------------------------------------------------------------------------
resource "aws_elasticache_subnet_group" "this" {
  name        = "${var.name}-redis"
  subnet_ids  = var.subnet_ids
  description = "Data-tier subnets for ${var.name} Redis."

  tags = var.tags
}

resource "aws_security_group" "this" {
  name_prefix = "${var.name}-redis-"
  description = "Redis for ${var.name}"
  vpc_id      = var.vpc_id

  # No egress, for the same reason as RDS: Redis initiates nothing, and the
  # absence of a route out is what stops a compromised cache node being used to
  # exfiltrate.

  tags = merge(var.tags, { Name = "${var.name}-redis" })

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_vpc_security_group_ingress_rule" "redis" {
  for_each = toset(var.allowed_security_group_ids)

  security_group_id            = aws_security_group.this.id
  referenced_security_group_id = each.value
  from_port                    = 6379
  to_port                      = 6379
  ip_protocol                  = "tcp"
  description                  = "Redis from ${each.value}"

  tags = var.tags
}

# -----------------------------------------------------------------------------
# Parameters
# -----------------------------------------------------------------------------
resource "aws_elasticache_parameter_group" "this" {
  name_prefix = "${var.name}-redis-"
  family      = local.family
  description = "Redis ${local.engine_major} parameters for ${var.name}"

  # This is a cache, so eviction under pressure is correct behaviour. The
  # default `volatile-lru` only evicts keys that carry a TTL and returns OOM
  # errors once those run out — which would surface as write failures on the
  # rate limiter rather than as a quietly smaller cache.
  parameter {
    name  = "maxmemory-policy"
    value = "allkeys-lru"
  }

  tags = var.tags

  lifecycle {
    create_before_destroy = true
  }
}

# -----------------------------------------------------------------------------
# AUTH token
#
# In-transit encryption without AUTH means anyone who reaches port 6379 gets an
# unauthenticated shell over the whole keyspace, TLS or not.
# -----------------------------------------------------------------------------
resource "random_password" "auth_token" {
  length = 64
  # ElastiCache rejects tokens containing '/', '"', '@' or spaces. Restricting
  # the alphabet here avoids a generated value that fails validation on roughly
  # one apply in three, non-deterministically.
  special          = true
  override_special = "!&#$^<>-"

  keepers = {
    # Bumping this in tfvars is the rotation mechanism. Rotation is not
    # automatic because it briefly rejects connections, so it must be a
    # deliberate act during a window rather than a side effect of an apply.
    version = var.auth_token_version
  }
}

# -----------------------------------------------------------------------------
# Replication group
# -----------------------------------------------------------------------------
resource "aws_elasticache_replication_group" "this" {
  replication_group_id = "${var.name}-redis"
  description          = "${var.name} cache and rate-limit counters"

  engine         = "redis"
  engine_version = var.engine_version
  node_type      = var.node_type
  port           = 6379

  parameter_group_name = aws_elasticache_parameter_group.this.name
  subnet_group_name    = aws_elasticache_subnet_group.this.name
  security_group_ids   = [aws_security_group.this.id]

  # One primary plus var.replica_count replicas.
  num_cache_clusters         = var.replica_count + 1
  automatic_failover_enabled = local.failover_enabled
  multi_az_enabled           = local.failover_enabled

  # At rest: a snapshot in S3 and the underlying volume both carry cached
  # destination URLs and rate-limit keys, which are user data.
  at_rest_encryption_enabled = true
  kms_key_id                 = var.kms_key_arn

  # In transit: the connection string is rediss://, so a downgrade to plaintext
  # fails to connect rather than silently succeeding in cleartext across the
  # VPC. That is the failure mode worth having.
  transit_encryption_enabled = true
  auth_token                 = random_password.auth_token.result
  # ROTATE sets the new token alongside the old so in-flight clients are not
  # severed; SET would invalidate the old token immediately and drop every
  # connected pod at once.
  auth_token_update_strategy = "ROTATE"

  # Snapshots exist for cache warming after a full replacement, not for
  # recovery — nothing here is a source of truth. Kept short deliberately.
  snapshot_retention_limit = var.snapshot_retention_days
  snapshot_window          = var.snapshot_window
  maintenance_window       = var.maintenance_window

  # A minor version upgrade triggers a failover. Redis failover costs a partial
  # cache flush and a latency spike on the Tier 0 path, so it belongs in a
  # window rather than in AWS's discretion.
  auto_minor_version_upgrade = false
  apply_immediately          = var.apply_immediately

  notification_topic_arn = var.sns_topic_arn

  # Slow-log and engine-log are the only record of what a stalled Redis was
  # doing. Without delivery they stay on the node and vanish with it.
  log_delivery_configuration {
    destination      = aws_cloudwatch_log_group.slow.name
    destination_type = "cloudwatch-logs"
    log_format       = "json"
    log_type         = "slow-log"
  }

  log_delivery_configuration {
    destination      = aws_cloudwatch_log_group.engine.name
    destination_type = "cloudwatch-logs"
    log_format       = "json"
    log_type         = "engine-log"
  }

  tags = merge(var.tags, { Name = "${var.name}-redis" })
}

# Not encrypted with the customer-managed key on purpose. A CMK on a log group
# requires a key policy grant for logs.<region>.amazonaws.com, and omitting it
# produces a group that accepts no writes — a failure that only appears when
# someone goes looking for a log during an incident. CloudWatch Logs is
# encrypted with an AWS-managed key regardless, and slow-log entries contain
# command names, not values.
resource "aws_cloudwatch_log_group" "slow" {
  name              = "/aws/elasticache/${var.name}/slow-log"
  retention_in_days = var.log_retention_days

  tags = var.tags
}

resource "aws_cloudwatch_log_group" "engine" {
  name              = "/aws/elasticache/${var.name}/engine-log"
  retention_in_days = var.log_retention_days

  tags = var.tags
}

# -----------------------------------------------------------------------------
# Alarms
# -----------------------------------------------------------------------------
resource "aws_cloudwatch_metric_alarm" "cpu" {
  alarm_name          = "${var.name}-redis-cpu"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 3
  metric_name         = "EngineCPUUtilization"
  namespace           = "AWS/ElastiCache"
  period              = 300
  statistic           = "Average"
  # EngineCPUUtilization, not CPUUtilization: Redis is single-threaded for
  # command execution, so on a multi-core node the instance-level metric sits
  # near 25% while the engine thread is already saturated.
  threshold          = 75
  alarm_description  = "Redis engine thread saturated on ${var.name}. Commands queue and the 250ms client timeout starts tripping the breaker."
  alarm_actions      = [var.sns_topic_arn]
  treat_missing_data = "missing"

  dimensions = {
    ReplicationGroupId = aws_elasticache_replication_group.this.id
  }

  tags = var.tags
}

resource "aws_cloudwatch_metric_alarm" "evictions" {
  alarm_name          = "${var.name}-redis-evictions"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 2
  metric_name         = "Evictions"
  namespace           = "AWS/ElastiCache"
  period              = 300
  statistic           = "Sum"
  # Some eviction is normal for an LRU cache. Sustained eviction means the
  # working set no longer fits, which shows up as a falling hit rate and more
  # PostgreSQL reads on the redirect path long before it shows up as an error.
  threshold          = var.eviction_alarm_threshold
  alarm_description  = "Sustained evictions on ${var.name}: working set exceeds the node. Hit rate falls and redirect load shifts to PostgreSQL."
  alarm_actions      = [var.sns_topic_arn]
  treat_missing_data = "notBreaching"

  dimensions = {
    ReplicationGroupId = aws_elasticache_replication_group.this.id
  }

  tags = var.tags
}

resource "aws_cloudwatch_metric_alarm" "memory" {
  alarm_name          = "${var.name}-redis-memory"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 3
  metric_name         = "DatabaseMemoryUsagePercentage"
  namespace           = "AWS/ElastiCache"
  period              = 300
  statistic           = "Average"
  threshold           = 80
  alarm_description   = "Redis memory above 80% on ${var.name}. Eviction pressure is imminent."
  alarm_actions       = [var.sns_topic_arn]
  treat_missing_data  = "missing"

  dimensions = {
    ReplicationGroupId = aws_elasticache_replication_group.this.id
  }

  tags = var.tags
}
