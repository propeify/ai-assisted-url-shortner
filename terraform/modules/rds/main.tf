# =============================================================================
# PostgreSQL — the system of record.
#
# This module takes every cross-cutting dependency (KMS key, SNS topic, the
# security groups permitted to connect) as an INPUT. It references no other
# module. The root module is the only place that knows the topology, which is
# what keeps the module graph acyclic.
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

data "aws_partition" "current" {}

locals {
  # The parameter group family must track the engine major version. Deriving it
  # means bumping engine_version from 16.x to 17.x cannot leave a postgres16
  # parameter group attached to a 17 instance — a mismatch AWS rejects at apply
  # with an error that names neither the family nor the version.
  engine_major = split(".", var.engine_version)[0]
  family       = "postgres${local.engine_major}"
}

# -----------------------------------------------------------------------------
# Network placement and reachability
# -----------------------------------------------------------------------------
resource "aws_db_subnet_group" "this" {
  name_prefix = "${var.name}-"
  subnet_ids  = var.subnet_ids
  description = "Data-tier subnets for ${var.name}. No internet route in either direction."

  tags = merge(var.tags, { Name = "${var.name}-rds" })

  lifecycle {
    # A subnet group cannot be modified in place when its subnets change, and
    # it cannot be deleted while the instance references it. Without
    # create_before_destroy the replacement deadlocks and the plan has to be
    # unpicked by hand.
    create_before_destroy = true
  }
}

resource "aws_security_group" "this" {
  name_prefix = "${var.name}-rds-"
  description = "PostgreSQL for ${var.name}"
  vpc_id      = var.vpc_id

  # No egress rules are declared, and that is deliberate. Terraform removes the
  # allow-all egress rule AWS attaches by default, so a compromised database
  # host has no network path out of the VPC. RDS never initiates outbound
  # connections for anything this application uses.

  tags = merge(var.tags, { Name = "${var.name}-rds" })

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_vpc_security_group_ingress_rule" "postgres" {
  for_each = toset(var.allowed_security_group_ids)

  security_group_id = aws_security_group.this.id
  # Referenced by security group, not by CIDR. A CIDR rule covering the private
  # subnets would also admit every future workload placed there — a bastion, a
  # Lambda, a CI runner — none of which should reach the database by default.
  referenced_security_group_id = each.value
  from_port                    = 5432
  to_port                      = 5432
  ip_protocol                  = "tcp"
  description                  = "PostgreSQL from ${each.value}"

  tags = var.tags
}

# -----------------------------------------------------------------------------
# Parameters
# -----------------------------------------------------------------------------
resource "aws_db_parameter_group" "this" {
  name_prefix = "${var.name}-"
  family      = local.family
  description = "PostgreSQL ${local.engine_major} parameters for ${var.name}"

  # The application connects with sslmode=require. This is the server-side half:
  # without it a client that fails to negotiate TLS is silently accepted in
  # plaintext, and the failure is invisible from both ends.
  parameter {
    name         = "rds.force_ssl"
    value        = "1"
    apply_method = "pending-reboot"
  }

  # Static parameter — it only takes effect after a reboot, so declaring it as
  # "immediate" would report success and change nothing.
  parameter {
    name         = "shared_preload_libraries"
    value        = "pg_stat_statements"
    apply_method = "pending-reboot"
  }

  # Anything slower than this is a candidate for the p99 budget being missed.
  # 1s rather than 0: logging every statement at 2,000 rps would cost more I/O
  # than the queries themselves.
  parameter {
    name         = "log_min_duration_statement"
    value        = "1000"
    apply_method = "immediate"
  }

  # A session that opens a transaction and stops holds row versions and blocks
  # autovacuum. At 100M rows that turns into table bloat and, eventually,
  # transaction-ID wraparound — a full outage with a multi-hour recovery.
  parameter {
    name         = "idle_in_transaction_session_timeout"
    value        = "60000"
    apply_method = "immediate"
  }

  parameter {
    name         = "log_connections"
    value        = "1"
    apply_method = "immediate"
  }

  parameter {
    name         = "log_disconnections"
    value        = "1"
    apply_method = "immediate"
  }

  # Logs the statement that was cancelled by a lock wait. Without it a lock
  # timeout appears in the logs with no indication of what was contended.
  parameter {
    name         = "log_lock_waits"
    value        = "1"
    apply_method = "immediate"
  }

  tags = var.tags

  lifecycle {
    # Parameter groups are replaced rather than updated when a static parameter
    # changes, and the old group cannot be deleted while attached.
    create_before_destroy = true
  }
}

# -----------------------------------------------------------------------------
# Enhanced monitoring
# -----------------------------------------------------------------------------
resource "aws_iam_role" "monitoring" {
  count = var.monitoring_interval > 0 ? 1 : 0

  name_prefix = "${substr(var.name, 0, 24)}-rds-mon-"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "monitoring.rds.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })

  tags = var.tags
}

resource "aws_iam_role_policy_attachment" "monitoring" {
  count = var.monitoring_interval > 0 ? 1 : 0

  role       = aws_iam_role.monitoring[0].name
  policy_arn = "arn:${data.aws_partition.current.partition}:iam::aws:policy/service-role/AmazonRDSEnhancedMonitoringRole"
}

# -----------------------------------------------------------------------------
# Instance
# -----------------------------------------------------------------------------

# Destroying and re-creating the instance would otherwise collide with the
# final snapshot left behind by the previous incarnation, because snapshot
# identifiers are unique per account and are not deleted with the instance.
resource "random_id" "final_snapshot" {
  byte_length = 4
}

resource "aws_db_instance" "this" {
  identifier = var.name

  engine         = "postgres"
  engine_version = var.engine_version
  instance_class = var.instance_class

  # gp3 rather than gp2: baseline IOPS are decoupled from volume size, so the
  # 100M-row workload does not have to over-provision storage to buy IOPS.
  storage_type          = "gp3"
  allocated_storage     = var.allocated_storage
  max_allocated_storage = var.max_allocated_storage

  # Encryption at rest cannot be enabled on an existing unencrypted instance —
  # it requires a snapshot, a copy, and a restore. Getting it right at create
  # time is the only cheap opportunity.
  storage_encrypted = true
  kms_key_id        = var.kms_key_arn

  db_name  = var.database_name
  username = var.master_username
  password = var.master_password
  port     = 5432

  multi_az               = var.multi_az
  db_subnet_group_name   = aws_db_subnet_group.this.name
  vpc_security_group_ids = [aws_security_group.this.id]
  parameter_group_name   = aws_db_parameter_group.this.name
  publicly_accessible    = false
  ca_cert_identifier     = var.ca_cert_identifier

  # A non-zero retention period is what enables point-in-time recovery, and PITR
  # is what actually delivers the 5-minute RPO: RDS ships write-ahead log
  # segments to S3 continuously and can restore to any second inside the window.
  # Nightly snapshots alone would give a 24-hour RPO.
  backup_retention_period = var.backup_retention_period
  backup_window           = var.backup_window
  copy_tags_to_snapshot   = true
  # Restoring into a new instance is the RTO path; the standby handles the
  # common case. Both depend on the backup above existing.
  maintenance_window = var.maintenance_window

  # Off by design. A minor version bump reboots the instance, and an unplanned
  # reboot of the system of record is an availability event. Upgrades are
  # performed by changing var.engine_version inside a maintenance window.
  auto_minor_version_upgrade = false
  apply_immediately          = var.apply_immediately

  deletion_protection       = var.deletion_protection
  skip_final_snapshot       = var.skip_final_snapshot
  final_snapshot_identifier = var.skip_final_snapshot ? null : "${var.name}-final-${random_id.final_snapshot.hex}"

  performance_insights_enabled          = var.performance_insights_enabled
  performance_insights_kms_key_id       = var.performance_insights_enabled ? var.kms_key_arn : null
  performance_insights_retention_period = var.performance_insights_enabled ? 7 : null

  monitoring_interval = var.monitoring_interval
  monitoring_role_arn = var.monitoring_interval > 0 ? aws_iam_role.monitoring[0].arn : null

  # Without this the Postgres log stays on the instance and is lost with it —
  # including the log lines explaining why it failed over.
  enabled_cloudwatch_logs_exports = ["postgresql", "upgrade"]

  tags = merge(var.tags, { Name = var.name })

  lifecycle {
    ignore_changes = [
      # Storage autoscaling raises allocated_storage outside Terraform. Without
      # this, the next apply plans to shrink the volume back to the declared
      # value — which RDS refuses, failing every subsequent apply.
      allocated_storage,
    ]
  }
}

# -----------------------------------------------------------------------------
# Alarms
#
# Each of these is a condition that is silent until it is an outage. They exist
# so the first notification is a page, not a customer.
# -----------------------------------------------------------------------------
resource "aws_cloudwatch_metric_alarm" "cpu" {
  alarm_name          = "${var.name}-rds-cpu"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 3
  metric_name         = "CPUUtilization"
  namespace           = "AWS/RDS"
  period              = 300
  statistic           = "Average"
  threshold           = 80
  alarm_description   = "Sustained CPU above 80% on ${var.name}. Redirect p99 degrades well before saturation."
  alarm_actions       = [var.sns_topic_arn]
  ok_actions          = [var.sns_topic_arn]
  treat_missing_data  = "missing"

  dimensions = {
    DBInstanceIdentifier = aws_db_instance.this.identifier
  }

  tags = var.tags
}

resource "aws_cloudwatch_metric_alarm" "free_storage" {
  alarm_name          = "${var.name}-rds-free-storage"
  comparison_operator = "LessThanThreshold"
  evaluation_periods  = 1
  metric_name         = "FreeStorageSpace"
  namespace           = "AWS/RDS"
  period              = 300
  statistic           = "Minimum"
  # 10% of the current allocation, in bytes. Storage autoscaling should act
  # first; this alarm fires when it has not, which means either the ceiling was
  # reached or autoscaling is in its six-hour cooldown.
  threshold          = var.allocated_storage * 1024 * 1024 * 1024 * 0.1
  alarm_description  = "Free storage below 10% on ${var.name}. A full volume puts PostgreSQL into read-only recovery."
  alarm_actions      = [var.sns_topic_arn]
  treat_missing_data = "breaching"

  dimensions = {
    DBInstanceIdentifier = aws_db_instance.this.identifier
  }

  tags = var.tags
}

resource "aws_cloudwatch_metric_alarm" "connections" {
  alarm_name          = "${var.name}-rds-connections"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 2
  metric_name         = "DatabaseConnections"
  namespace           = "AWS/RDS"
  period              = 60
  statistic           = "Maximum"
  threshold           = var.connection_alarm_threshold
  # maxReplicas x PG_POOL_MAX is bounded by the HPA ceiling, but a connection
  # leak or a stuck pool bypasses that arithmetic entirely. Exhausting
  # max_connections locks out the migration job and every break-glass session.
  alarm_description  = "Connection count approaching max_connections on ${var.name}."
  alarm_actions      = [var.sns_topic_arn]
  treat_missing_data = "missing"

  dimensions = {
    DBInstanceIdentifier = aws_db_instance.this.identifier
  }

  tags = var.tags
}

resource "aws_cloudwatch_metric_alarm" "transaction_id_wraparound" {
  alarm_name          = "${var.name}-rds-txid-wraparound"
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  metric_name         = "MaximumUsedTransactionIDs"
  namespace           = "AWS/RDS"
  period              = 3600
  statistic           = "Maximum"
  # 1 billion of the 2.1 billion budget. Reaching the ceiling forces PostgreSQL
  # into single-user recovery mode — hours of downtime with no shortcut, and the
  # only warning is this metric climbing over days.
  threshold          = 1000000000
  alarm_description  = "Transaction ID age climbing on ${var.name}. Autovacuum is not keeping up."
  alarm_actions      = [var.sns_topic_arn]
  treat_missing_data = "missing"

  dimensions = {
    DBInstanceIdentifier = aws_db_instance.this.identifier
  }

  tags = var.tags
}
