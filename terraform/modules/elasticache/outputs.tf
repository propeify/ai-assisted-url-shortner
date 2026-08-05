output "primary_endpoint_address" {
  description = "Primary endpoint. Follows the promoted node after a failover, so REDIS_URL does not need rewriting when one happens."
  value       = aws_elasticache_replication_group.this.primary_endpoint_address
}

output "reader_endpoint_address" {
  description = "Round-robin reader endpoint across the replicas. Unused today — the application writes rate-limit counters on the same connection it reads the cache from, so splitting would introduce read-after-write staleness in the limiter."
  value       = aws_elasticache_replication_group.this.reader_endpoint_address
}

output "port" {
  description = "Redis port."
  value       = aws_elasticache_replication_group.this.port
}

output "auth_token" {
  description = "AUTH token. Written into Secrets Manager by the root module and never surfaced anywhere else."
  value       = random_password.auth_token.result
  sensitive   = true
}

output "replication_group_id" {
  description = "Replication group id, for CloudWatch dimensions and failover commands."
  value       = aws_elasticache_replication_group.this.id
}

output "security_group_id" {
  description = "Security group in front of the cache."
  value       = aws_security_group.this.id
}

output "failover_enabled" {
  description = "Whether automatic failover is actually active. Reports the reconciled value, not the requested one — automatic_failover is forced off when replica_count is 0."
  value       = aws_elasticache_replication_group.this.automatic_failover_enabled
}
