# =============================================================================
# Provider and state configuration.
# =============================================================================

terraform {
  # Pinned to a minor floor with a major ceiling. `>= 1.9` alone would let a
  # future 2.x in and break the configuration on an unattended CI run; an exact
  # pin would block patch releases that fix state-corruption bugs.
  required_version = "~> 1.9"

  required_providers {
    aws = {
      source = "hashicorp/aws"
      # ~> 5.60 — the 5.x line is API-stable. Provider majors rename and remove
      # attributes, and finding that out during a production apply is the worst
      # possible time.
      version = "~> 5.60"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.6"
    }
    tls = {
      source  = "hashicorp/tls"
      version = "~> 4.0"
    }
  }

  # ---------------------------------------------------------------------------
  # Remote state.
  #
  # Local state is unusable the moment more than one person or one CI runner
  # touches the infrastructure: two concurrent applies with no shared lock will
  # both read the same state, both plan against it, and one will silently
  # destroy what the other created.
  #
  # S3 holds the state; DynamoDB holds the lock. Versioning on the bucket is
  # the recovery path for a corrupted or truncated state file — the one failure
  # mode from which there is otherwise no way back.
  #
  # Partial configuration: `key` differs per environment and is supplied at
  # init time, so one root module serves dev/staging/production without the
  # copy-paste divergence that separate root modules invariably develop.
  #
  # `key` is deliberately ABSENT here rather than carrying a placeholder. A
  # placeholder is a value that works: the first `terraform init` without a
  # -backend-config would succeed and quietly point three environments at one
  # state file. Omitting it makes that init fail and say so.
  #
  #   terraform init -backend-config=backend.hcl        # see backend.hcl.example
  #   terraform init -backend=false                     # validation only, no state
  # ---------------------------------------------------------------------------
  backend "s3" {
    bucket         = "url-shortener-tfstate"
    region         = "eu-west-1"
    dynamodb_table = "url-shortener-tflock"
    # State contains the RDS master password and every secret value in plain
    # text. Encryption at rest on the bucket is not optional.
    encrypt = true
  }
}

provider "aws" {
  region = var.aws_region

  # Applied to every resource that supports tagging, so cost allocation and
  # incident scoping do not depend on remembering to tag each resource.
  default_tags {
    tags = {
      # var.project_name rather than a literal: a hardcoded value here diverges
      # from the resource name prefix the moment anyone forks or renames, and
      # cost allocation then splits across two tag values with no error.
      Project     = var.project_name
      Environment = var.environment
      ManagedBy   = "terraform"
      Repository  = "ai-assisted-url-shortener"
    }
  }
}
