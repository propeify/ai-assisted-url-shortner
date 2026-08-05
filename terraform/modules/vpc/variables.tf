variable "name" {
  description = "Name prefix for all resources in this module."
  type        = string
}

variable "cluster_name" {
  description = "EKS cluster name, used for the kubernetes.io/cluster subnet discovery tags."
  type        = string
}

variable "vpc_cidr" {
  description = "VPC CIDR block."
  type        = string
}

variable "availability_zones" {
  description = "AZ names, in order. Index-aligned with the three subnet CIDR lists."
  type        = list(string)
}

variable "public_subnet_cidrs" {
  description = "Public subnet CIDRs, one per AZ."
  type        = list(string)
}

variable "private_subnet_cidrs" {
  description = "Private subnet CIDRs, one per AZ. EKS nodes live here."
  type        = list(string)
}

variable "data_subnet_cidrs" {
  description = "Data subnet CIDRs, one per AZ. No internet route in either direction."
  type        = list(string)
}

variable "single_nat_gateway" {
  description = "Share one NAT gateway across all AZs. Cheaper, and makes one AZ a dependency of all the others."
  type        = bool
  default     = false
}

variable "enable_flow_logs" {
  description = "Emit VPC flow logs to CloudWatch."
  type        = bool
  default     = true
}

variable "tags" {
  description = "Tags applied to every resource."
  type        = map(string)
  default     = {}
}
