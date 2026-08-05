# =============================================================================
# Outputs.
#
# Two audiences: the deploy pipeline, which needs the cluster and the secret
# name to run `helm upgrade`, and an incident responder, who needs to reach the
# datastores without reconstructing anything from the console.
#
# No output carries a credential. The connection strings live in Secrets
# Manager; a `terraform output` that printed them would put them into every CI
# log that ran it.
# =============================================================================

# -----------------------------------------------------------------------------
# Network
# -----------------------------------------------------------------------------
output "vpc_id" {
  description = "VPC id."
  value       = module.vpc.vpc_id
}

output "vpc_cidr" {
  description = "VPC CIDR. This is the value networkPolicy.dataPlaneCidr must carry in the Helm values — the egress rules address RDS and ElastiCache by CIDR because they are outside the cluster."
  value       = module.vpc.vpc_cidr
}

output "private_subnet_ids" {
  description = "Private subnet ids. EKS nodes."
  value       = module.vpc.private_subnet_ids
}

output "data_subnet_ids" {
  description = "Data subnet ids. RDS and ElastiCache. No internet route in either direction."
  value       = module.vpc.data_subnet_ids
}

# -----------------------------------------------------------------------------
# Cluster
# -----------------------------------------------------------------------------
output "cluster_name" {
  description = "EKS cluster name."
  value       = module.eks.cluster_name
}

output "cluster_endpoint" {
  description = "Kubernetes API server endpoint."
  value       = module.eks.cluster_endpoint
}

output "cluster_version" {
  description = "Running control plane version."
  value       = module.eks.cluster_version
}

output "configure_kubectl" {
  description = "Command to write a kubeconfig entry for this cluster."
  value       = "aws eks update-kubeconfig --region ${var.aws_region} --name ${module.eks.cluster_name}"
}

output "oidc_provider_arn" {
  description = "Cluster IAM OIDC provider. Needed to scope any further IRSA role."
  value       = module.eks.oidc_provider_arn
}

output "node_security_group_id" {
  description = "Security group attached to the worker nodes. Add it to allowed_security_group_ids on a datastore to grant a new client access."
  value       = module.eks.node_security_group_id
}

# -----------------------------------------------------------------------------
# Datastores
#
# Hostnames only. The passwords are in Secrets Manager and stay there.
# -----------------------------------------------------------------------------
output "rds_endpoint_address" {
  description = "PostgreSQL hostname. On multi-AZ this follows the primary through a failover, so nothing needs rewriting when one happens."
  value       = module.rds.endpoint_address
}

output "rds_instance_id" {
  description = "DB instance identifier, for CloudWatch and for the point-in-time restore that implements the 30-minute RTO."
  value       = module.rds.instance_id
}

output "rds_point_in_time_restore_command" {
  description = "The RPO is only real if someone has run this. Rehearse it against a non-production restore target."
  value       = module.rds.latest_restorable_time_note
}

output "redis_primary_endpoint_address" {
  description = "Redis primary hostname. Reached over TLS (rediss://) with an AUTH token; a plaintext redis:// connection fails rather than downgrading."
  value       = module.elasticache.primary_endpoint_address
}

output "redis_automatic_failover_enabled" {
  description = "Whether failover is ACTUALLY active. Reports the reconciled value — requesting failover with redis_replicas = 0 leaves it off, because there is no replica to promote."
  value       = module.elasticache.failover_enabled
}

# -----------------------------------------------------------------------------
# Secrets and the Helm contract
# -----------------------------------------------------------------------------
output "app_secret_name" {
  description = "Secrets Manager entry holding the runtime credentials. Must equal secrets.externalSecrets.remoteSecretName in the Helm values; a mismatch produces an ExternalSecret that never syncs and pods that crash-loop on config validation."
  value       = module.secrets.application_secret_name
}

output "app_secret_arn" {
  description = "ARN of the runtime secret."
  value       = module.secrets.application_secret_arn
}

output "external_secrets_role_arn" {
  description = "IRSA role the External Secrets Operator assumes. Annotate its ServiceAccount with eks.amazonaws.com/role-arn set to this value; the application pods themselves get no AWS identity at all."
  value       = module.secrets.reader_role_arn
}

output "external_secrets_service_account_annotation" {
  description = "Ready-to-apply annotation for the operator's ServiceAccount."
  value       = "kubectl -n ${var.external_secrets_namespace} annotate serviceaccount external-secrets eks.amazonaws.com/role-arn=${module.secrets.reader_role_arn} --overwrite"
}

output "app_namespace" {
  description = "Namespace the workload is expected in. The Helm release must target this namespace for the projected Secret to be visible to the pods."
  value       = var.app_namespace
}

output "kms_key_arn" {
  description = "Customer-managed key encrypting RDS storage, ElastiCache, Secrets Manager, the SNS alarm topic and the Kubernetes Secrets envelope. Created at the root and passed down, which is what keeps the module graph acyclic."
  value       = aws_kms_key.main.arn
}

output "alarm_topic_arn" {
  description = "SNS topic every CloudWatch alarm publishes to."
  value       = aws_sns_topic.alarms.arn
}
