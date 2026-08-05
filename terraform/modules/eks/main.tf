# =============================================================================
# EKS — control plane, OIDC provider, and one managed node group.
#
# ORCHESTRATOR CHOICE (EKS over ECS Fargate) is argued in full at the top of
# terraform/main.tf. In one line: the reliability design is expressed in
# Kubernetes primitives that ECS has no equivalent for — independent liveness
# and readiness probes, a PodDisruptionBudget, and hard zone topology spread —
# and re-expressing it on ECS would mean weakening it.
#
# This module takes kms_key_arn as an input and creates no KMS key of its own.
# Creating one here, or reaching into the secrets module for one, is what
# produced the eks <-> secrets cycle that Terraform rejects at plan time.
# =============================================================================

terraform {
  required_version = "~> 1.9"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.60"
    }
    tls = {
      source  = "hashicorp/tls"
      version = "~> 4.0"
    }
  }
}

data "aws_partition" "current" {}

locals {
  # Empty list means private-only. AWS rejects an explicitly empty
  # publicAccessCidrs, so the argument is omitted entirely in that case rather
  # than sent as [] — which would fail the apply after the control plane has
  # already begun creating.
  public_access_enabled = length(var.endpoint_public_access_cidrs) > 0
}

# -----------------------------------------------------------------------------
# Control plane IAM
# -----------------------------------------------------------------------------
resource "aws_iam_role" "cluster" {
  name_prefix = "${substr(var.name, 0, 24)}-cluster-"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "eks.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })

  tags = var.tags
}

resource "aws_iam_role_policy_attachment" "cluster" {
  role       = aws_iam_role.cluster.name
  policy_arn = "arn:${data.aws_partition.current.partition}:iam::aws:policy/AmazonEKSClusterPolicy"
}

# Required for security groups for pods and for the control plane to manage
# ENIs in the private subnets.
resource "aws_iam_role_policy_attachment" "cluster_vpc_resource_controller" {
  role       = aws_iam_role.cluster.name
  policy_arn = "arn:${data.aws_partition.current.partition}:iam::aws:policy/AmazonEKSVPCResourceController"
}

# Envelope encryption of Kubernetes Secrets is performed by the control plane
# using this role. The KMS key carries the default policy, which delegates to
# IAM — so without this grant the cluster is created and every write to a
# Secret fails afterwards, which looks like an etcd problem and is not one.
resource "aws_iam_role_policy" "cluster_kms" {
  name_prefix = "eks-secrets-envelope-"
  role        = aws_iam_role.cluster.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect = "Allow"
      Action = [
        "kms:Encrypt",
        "kms:Decrypt",
        "kms:ReEncrypt*",
        "kms:GenerateDataKey*",
        "kms:DescribeKey",
      ]
      Resource = var.kms_key_arn
    }]
  })
}

# Created explicitly, before the cluster. EKS auto-creates this log group on
# first write with retention set to "never expire" — an unbounded and
# permanently growing cost line that nobody notices for a year.
resource "aws_cloudwatch_log_group" "cluster" {
  name              = "/aws/eks/${var.name}/cluster"
  retention_in_days = var.log_retention_days

  tags = var.tags
}

# -----------------------------------------------------------------------------
# Cluster
# -----------------------------------------------------------------------------
resource "aws_eks_cluster" "this" {
  name     = var.name
  version  = var.kubernetes_version
  role_arn = aws_iam_role.cluster.arn

  # `audit` is the one that matters after an incident: it is the only record of
  # who called what against the API server. `authenticator` explains failed
  # logins that otherwise present as an unexplained 401.
  enabled_cluster_log_types = ["api", "audit", "authenticator"]

  access_config {
    # API_AND_CONFIG_MAP rather than CONFIG_MAP: access entries are an API
    # object with an audit trail, whereas aws-auth is a ConfigMap that anyone
    # with edit rights on kube-system can rewrite, including to grant
    # themselves cluster-admin.
    authentication_mode = "API_AND_CONFIG_MAP"
    # The principal running this apply keeps admin access. Without it a
    # private-endpoint cluster can be created that nobody can subsequently
    # authenticate to, and the recovery is a rebuild.
    bootstrap_cluster_creator_admin_permissions = true
  }

  encryption_config {
    # Kubernetes Secrets are base64, not encrypted, in etcd by default. This is
    # the difference between an etcd snapshot being an inconvenience and being
    # a disclosure of every credential in the cluster.
    resources = ["secrets"]

    provider {
      key_arn = var.kms_key_arn
    }
  }

  vpc_config {
    subnet_ids = var.subnet_ids

    # Private access is always on. With public access disabled it is the ONLY
    # path to the API server, and a cluster with neither is unreachable.
    endpoint_private_access = true
    endpoint_public_access  = local.public_access_enabled
    public_access_cidrs     = local.public_access_enabled ? var.endpoint_public_access_cidrs : null
  }

  kubernetes_network_config {
    ip_family = "ipv4"
  }

  # The policy attachments must exist before the cluster is created; EKS calls
  # back into them during creation. Without the explicit dependency Terraform
  # is free to create the cluster first and the apply fails intermittently.
  depends_on = [
    aws_iam_role_policy_attachment.cluster,
    aws_iam_role_policy_attachment.cluster_vpc_resource_controller,
    aws_iam_role_policy.cluster_kms,
    aws_cloudwatch_log_group.cluster,
  ]

  tags = merge(var.tags, { Name = var.name })
}

# -----------------------------------------------------------------------------
# OIDC provider — the basis for IRSA
#
# Every AWS permission the cluster grants is scoped to a namespace and service
# account through this provider. The alternative — node instance profile
# permissions — grants those rights to every pod on the node.
# -----------------------------------------------------------------------------
data "tls_certificate" "oidc" {
  url = aws_eks_cluster.this.identity[0].oidc[0].issuer
}

resource "aws_iam_openid_connect_provider" "this" {
  url             = aws_eks_cluster.this.identity[0].oidc[0].issuer
  client_id_list  = ["sts.amazonaws.com"]
  thumbprint_list = [data.tls_certificate.oidc.certificates[0].sha1_fingerprint]

  tags = var.tags
}

# -----------------------------------------------------------------------------
# Node IAM
# -----------------------------------------------------------------------------
resource "aws_iam_role" "node" {
  name_prefix = "${substr(var.name, 0, 24)}-node-"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "ec2.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })

  tags = var.tags
}

resource "aws_iam_role_policy_attachment" "node" {
  for_each = toset([
    "AmazonEKSWorkerNodePolicy",
    "AmazonEKS_CNI_Policy",
    "AmazonEC2ContainerRegistryReadOnly",
    # SSM Session Manager instead of SSH. No inbound port 22, no key pairs to
    # distribute or rotate, and every session is logged.
    "AmazonSSMManagedInstanceCore",
  ])

  role       = aws_iam_role.node.name
  policy_arn = "arn:${data.aws_partition.current.partition}:iam::aws:policy/${each.value}"
}

# -----------------------------------------------------------------------------
# Launch template
#
# Exists for one reason: managed node groups do not expose IMDS hardening or
# root volume encryption without it.
# -----------------------------------------------------------------------------
resource "aws_launch_template" "node" {
  name_prefix = "${var.name}-node-"
  description = "EKS worker nodes for ${var.name}"

  # No image_id and no user_data: EKS injects both from the node group's
  # ami_type. Setting either here silently takes over bootstrapping and the
  # nodes never join the cluster.

  metadata_options {
    http_endpoint = "enabled"
    # IMDSv1 is a plain unauthenticated GET, which is exactly what an SSRF in a
    # URL shortener would reach. IMDSv2 requires a PUT to obtain a token, and
    # that PUT is what a forged outbound request cannot make.
    http_tokens = "required"
    # Hop limit 1 means a packet from a pod's network namespace expires before
    # reaching 169.254.169.254, so only host-network processes (kubelet, the
    # CNI daemonset) can read the node's IAM credentials. This is the control
    # that stops an application compromise becoming a node-role compromise.
    http_put_response_hop_limit = 1
    instance_metadata_tags      = "disabled"
  }

  block_device_mappings {
    device_name = "/dev/xvda"

    ebs {
      volume_size = var.node_disk_size_gb
      volume_type = "gp3"
      # Encrypted with the AWS-managed EBS key rather than the customer-managed
      # key used elsewhere. A CMK on an autoscaled root volume requires a grant
      # for the EC2 Auto Scaling service-linked role in the key policy;
      # omitting it produces node groups that fail to scale out with an opaque
      # "client error on launch" hours after a clean apply. Container images
      # and ephemeral scratch are not worth that failure mode.
      encrypted             = "true"
      delete_on_termination = "true"
    }
  }

  monitoring {
    enabled = true
  }

  tag_specifications {
    resource_type = "instance"
    tags          = merge(var.tags, { Name = "${var.name}-node" })
  }

  tag_specifications {
    resource_type = "volume"
    tags          = merge(var.tags, { Name = "${var.name}-node" })
  }

  tags = var.tags

  lifecycle {
    create_before_destroy = true
  }
}

# -----------------------------------------------------------------------------
# Node group
# -----------------------------------------------------------------------------
resource "aws_eks_node_group" "this" {
  cluster_name    = aws_eks_cluster.this.name
  node_group_name = "${var.name}-general"
  node_role_arn   = aws_iam_role.node.arn
  subnet_ids      = var.subnet_ids

  ami_type       = var.ami_type
  capacity_type  = var.capacity_type
  instance_types = var.instance_types

  scaling_config {
    min_size     = var.min_size
    max_size     = var.max_size
    desired_size = var.desired_size
  }

  update_config {
    # A third of the group at a time. The API deployment's PDB requires 2 of 3
    # replicas available, so draining more nodes at once stalls the upgrade on
    # an eviction the budget will never grant.
    max_unavailable_percentage = 33
  }

  launch_template {
    id = aws_launch_template.node.id
    # latest_version, not a pinned number: pinning means an IMDS or disk change
    # to the template applies to new nodes only after someone remembers to bump
    # this too.
    version = aws_launch_template.node.latest_version
  }

  labels = {
    workload = "general"
  }

  depends_on = [aws_iam_role_policy_attachment.node]

  tags = var.tags

  lifecycle {
    ignore_changes = [
      # The cluster autoscaler owns this number at runtime. Without the ignore,
      # every apply resets the group to var.desired_size — which during a
      # traffic peak is a deliberate capacity cut applied by a config change.
      scaling_config[0].desired_size,
    ]

    # AWS accepts multiple instance types on a managed node group only when the
    # capacity type is SPOT. On ON_DEMAND the extra types are rejected at
    # apply, roughly fifteen minutes in, after the control plane already exists.
    # Caught here so it surfaces at plan time instead.
    precondition {
      condition     = var.capacity_type == "SPOT" || length(var.instance_types) == 1
      error_message = "An ON_DEMAND managed node group accepts exactly one instance type. Set capacity_type = \"SPOT\" to use a diversified list, or reduce instance_types to a single entry."
    }

    precondition {
      condition     = var.max_size >= var.min_size && var.desired_size >= var.min_size && var.desired_size <= var.max_size
      error_message = "Node group sizes must satisfy min_size <= desired_size <= max_size."
    }
  }
}

# -----------------------------------------------------------------------------
# Add-ons
#
# Versions are deliberately unpinned so EKS installs the default compatible
# with the control plane version. A pinned add-on version is the usual reason a
# Kubernetes minor upgrade fails halfway.
# -----------------------------------------------------------------------------
resource "aws_eks_addon" "this" {
  for_each = toset(var.cluster_addons)

  cluster_name = aws_eks_cluster.this.name
  addon_name   = each.value

  resolve_conflicts_on_create = "OVERWRITE"
  resolve_conflicts_on_update = "OVERWRITE"

  # coredns has replicas that cannot schedule until nodes exist, and its
  # creation times out rather than waiting.
  depends_on = [aws_eks_node_group.this]

  tags = var.tags
}
