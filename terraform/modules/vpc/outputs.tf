output "vpc_id" {
  description = "VPC id."
  value       = aws_vpc.this.id
}

output "vpc_cidr" {
  description = "VPC CIDR. Consumed by the Kubernetes NetworkPolicy egress rules, which address RDS and ElastiCache by CIDR because they are outside the cluster."
  value       = aws_vpc.this.cidr_block
}

output "public_subnet_ids" {
  description = "Public subnet ids."
  value       = aws_subnet.public[*].id
}

output "private_subnet_ids" {
  description = "Private subnet ids. EKS nodes."
  value       = aws_subnet.private[*].id
}

output "data_subnet_ids" {
  description = "Data subnet ids. RDS and ElastiCache."
  value       = aws_subnet.data[*].id
}

output "availability_zones" {
  description = "AZs in use."
  value       = var.availability_zones
}
