output "cluster_name" {
  description = "Cluster name."
  value       = aws_eks_cluster.this.name
}

output "cluster_endpoint" {
  description = "API server endpoint."
  value       = aws_eks_cluster.this.endpoint
}

output "cluster_certificate_authority_data" {
  description = "Base64 CA bundle for the API server, for building a kubeconfig without calling the AWS API."
  value       = aws_eks_cluster.this.certificate_authority[0].data
  sensitive   = true
}

output "cluster_version" {
  description = "Running control plane version."
  value       = aws_eks_cluster.this.version
}

output "cluster_security_group_id" {
  description = "Security group EKS created for control-plane-to-node traffic."
  value       = aws_eks_cluster.this.vpc_config[0].cluster_security_group_id
}

output "node_security_group_id" {
  description = "Security group attached to managed worker nodes. This is the group the rds and elasticache modules allow inbound from, which is why the compute module is a dependency of the datastores and not the other way round."
  value       = aws_eks_cluster.this.vpc_config[0].cluster_security_group_id
}

output "oidc_provider_arn" {
  description = "IAM OIDC provider ARN for the cluster. Consumed by the secrets module to scope the IRSA trust policy."
  value       = aws_iam_openid_connect_provider.this.arn
}

output "oidc_provider_url" {
  description = "OIDC issuer with the https:// scheme stripped, ready to concatenate with \":sub\" and \":aud\" in IAM conditions. Leaving the scheme on yields a policy that applies cleanly and never matches."
  value       = replace(aws_iam_openid_connect_provider.this.url, "https://", "")
}

output "node_role_arn" {
  description = "Worker node IAM role ARN. Needed to add an EKS access entry or an aws-auth mapping for a new node group."
  value       = aws_iam_role.node.arn
}

output "node_group_name" {
  description = "Managed node group name."
  value       = aws_eks_node_group.this.node_group_name
}
