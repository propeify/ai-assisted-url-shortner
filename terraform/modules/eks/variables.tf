variable "name" {
  description = "Cluster name and resource name prefix."
  type        = string

  validation {
    condition     = can(regex("^[a-zA-Z][a-zA-Z0-9-_]{1,99}$", var.name))
    error_message = "name must start with a letter and be at most 100 characters."
  }
}

variable "kubernetes_version" {
  description = "EKS control plane minor version, e.g. \"1.30\". Patch versions are managed by AWS and must not appear here."
  type        = string

  validation {
    condition     = can(regex("^1\\.(2[7-9]|3[0-9])$", var.kubernetes_version))
    error_message = "kubernetes_version must be a supported EKS minor version between 1.27 and 1.39, with no patch component."
  }
}

variable "vpc_id" {
  description = "VPC the cluster is created in."
  type        = string
}

variable "subnet_ids" {
  description = "Private subnet ids for the control plane ENIs and the worker nodes. Private, because a node with a public IP is directly reachable and depends entirely on its security group being correct."
  type        = list(string)

  validation {
    # The control plane places ENIs in at least two AZs and refuses to create
    # otherwise, after several minutes of waiting.
    condition     = length(var.subnet_ids) >= 2
    error_message = "subnet_ids must span at least 2 availability zones."
  }
}

variable "endpoint_public_access_cidrs" {
  description = "CIDRs allowed to reach the public API server endpoint. An empty list disables public access entirely, leaving the private endpoint (VPN or bastion) as the only path."
  type        = list(string)
  default     = []

  validation {
    condition     = !contains(var.endpoint_public_access_cidrs, "0.0.0.0/0")
    error_message = "0.0.0.0/0 exposes the Kubernetes API server to the entire internet. Use an allowlist, or an empty list for a private-only endpoint."
  }
}

variable "kms_key_arn" {
  description = "Customer-managed KMS key for envelope encryption of Kubernetes Secrets. Created in the ROOT module and passed down; creating it inside this module or reading it from the secrets module is what produced the module cycle."
  type        = string

  validation {
    condition     = can(regex("^arn:aws[a-z-]*:kms:", var.kms_key_arn))
    error_message = "kms_key_arn must be a full KMS key ARN — EKS encryption_config rejects aliases."
  }
}

variable "instance_types" {
  description = "Worker instance types. AWS permits more than one only for SPOT capacity; an ON_DEMAND managed node group takes exactly one."
  type        = list(string)

  validation {
    condition     = length(var.instance_types) > 0
    error_message = "instance_types must not be empty."
  }
}

variable "capacity_type" {
  description = "ON_DEMAND or SPOT. SPOT halves the bill and adds two-minute interruption notices; the API's PDB and 3-AZ spread survive that, but a 99.95% redirect tier should not depend on it."
  type        = string
  default     = "ON_DEMAND"

  validation {
    condition     = contains(["ON_DEMAND", "SPOT"], var.capacity_type)
    error_message = "capacity_type must be ON_DEMAND or SPOT."
  }
}

variable "ami_type" {
  description = "Managed node group AMI family. AL2023 is the current default; AL2 is end-of-support."
  type        = string
  default     = "AL2023_x86_64_STANDARD"

  validation {
    condition = contains([
      "AL2023_x86_64_STANDARD",
      "AL2023_ARM_64_STANDARD",
      "BOTTLEROCKET_x86_64",
      "BOTTLEROCKET_ARM_64",
    ], var.ami_type)
    error_message = "ami_type must be one of the AL2023 or Bottlerocket variants."
  }
}

variable "min_size" {
  description = "Minimum nodes. Must hold the API's PDB minAvailable plus the worker plus system pods, or the first node drain deadlocks and the cluster upgrade never completes."
  type        = number

  validation {
    condition     = var.min_size >= 2
    error_message = "min_size must be at least 2; a single node cannot satisfy any PodDisruptionBudget during a drain."
  }
}

variable "max_size" {
  description = "Maximum nodes the autoscaler may create."
  type        = number
}

variable "desired_size" {
  description = "Initial node count. Ignored on subsequent applies so Terraform does not fight the cluster autoscaler."
  type        = number
}

variable "node_disk_size_gb" {
  description = "Root volume per node. Holds container images and ephemeral scratch; too small and the kubelet starts evicting pods for disk pressure, which presents as random pod restarts."
  type        = number
  default     = 50

  validation {
    condition     = var.node_disk_size_gb >= 30
    error_message = "node_disk_size_gb must be at least 30; below that the kubelet hits its imagefs eviction threshold during a normal rollout."
  }
}

variable "cluster_addons" {
  description = "EKS-managed add-ons. Versions are intentionally unpinned so EKS selects one compatible with the control plane."
  type        = list(string)
  default     = ["vpc-cni", "coredns", "kube-proxy"]
}

variable "log_retention_days" {
  description = "CloudWatch retention for the control plane logs. EKS would otherwise create the log group with no expiry at all."
  type        = number
  default     = 90

  validation {
    condition     = var.log_retention_days >= 30
    error_message = "log_retention_days must be at least 30; the audit log is the only record of API server activity after an incident."
  }
}

variable "tags" {
  description = "Tags applied to every resource in this module."
  type        = map(string)
  default     = {}
}
