output "endpoint_address" {
  description = "DNS name of the instance. On multi-AZ this resolves to whichever node is currently primary, so it survives a failover without a configuration change."
  value       = aws_db_instance.this.address
}

output "endpoint" {
  description = "host:port form, as RDS reports it."
  value       = aws_db_instance.this.endpoint
}

output "port" {
  description = "PostgreSQL port."
  value       = aws_db_instance.this.port
}

output "database_name" {
  description = "Initial database name."
  value       = aws_db_instance.this.db_name
}

output "master_username" {
  description = "Master username. Assembled into DATABASE_URL by the root module."
  value       = aws_db_instance.this.username
}

output "instance_id" {
  description = "DB instance identifier, for CloudWatch dimensions and restore commands."
  value       = aws_db_instance.this.identifier
}

output "instance_arn" {
  description = "DB instance ARN."
  value       = aws_db_instance.this.arn
}

output "security_group_id" {
  description = "Security group in front of the instance. Needed to add a further client without editing this module."
  value       = aws_security_group.this.id
}

output "latest_restorable_time_note" {
  description = "How to exercise the RPO. Point-in-time recovery is only real if someone has run it."
  value       = "aws rds restore-db-instance-to-point-in-time --source-db-instance-identifier ${aws_db_instance.this.identifier} --target-db-instance-identifier ${aws_db_instance.this.identifier}-pitr --restore-time <ISO8601>"
}
