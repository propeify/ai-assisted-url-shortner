{{/*
Shared naming and labelling. Centralised because a selector is immutable after
first install: if two templates compute matchLabels even slightly differently,
the Deployment cannot be upgraded in place and has to be deleted and recreated.
*/}}

{{- define "url-shortener.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "url-shortener.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- $name := default .Chart.Name .Values.nameOverride -}}
{{- if contains $name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- define "url-shortener.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{/*
Full label set, including version. Applied to metadata only — never to
selectors, because app.kubernetes.io/version changes on every release and a
selector containing it would orphan the previous ReplicaSet's pods.
*/}}
{{- define "url-shortener.labels" -}}
helm.sh/chart: {{ include "url-shortener.chart" . }}
{{ include "url-shortener.selectorLabels" . }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
app.kubernetes.io/part-of: url-shortener
{{- with .Values.environment }}
url-shortener.dev/environment: {{ . | quote }}
{{- end -}}
{{- end -}}

{{/*
Selector labels: the immutable subset. Nothing that changes between releases
may appear here.
*/}}
{{- define "url-shortener.selectorLabels" -}}
app.kubernetes.io/name: {{ include "url-shortener.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "url-shortener.api.selectorLabels" -}}
{{ include "url-shortener.selectorLabels" . }}
app.kubernetes.io/component: api
{{- end -}}

{{- define "url-shortener.worker.selectorLabels" -}}
{{ include "url-shortener.selectorLabels" . }}
app.kubernetes.io/component: worker
{{- end -}}

{{/*
API replica count and resources.

infrastructure/environments/<env>/values.yaml sets `replicaCount` and
`resources` at the ROOT of the values tree; the chart's own defaults live under
`api`. Helm merges unrecognised top-level keys without complaint, so reading
only `.Values.api.*` would accept the production file and silently ignore it —
including its deliberate omission of a CPU limit, which would then be
reinstated from the chart default and throttle the redirect path.

Root wins when set. `default` treats null and {} as unset, so a chart used
without an environment file behaves exactly as before.
*/}}
{{- define "url-shortener.api.replicaCount" -}}
{{- default .Values.api.replicaCount .Values.replicaCount -}}
{{- end -}}

{{- define "url-shortener.api.resources" -}}
{{- toYaml (default .Values.api.resources .Values.resources) -}}
{{- end -}}

{{/*
The number of API replicas that will actually exist at steady state.

The HPA's floor when autoscaling is on, otherwise the replica count. The PDB
guard needs this rather than autoscaling.minReplicas: with autoscaling
disabled, minReplicas is still whatever the chart default says, so comparing
against it would happily emit minAvailable: 2 alongside a single replica — a
budget that can never be satisfied and that deadlocks every node drain.
*/}}
{{- define "url-shortener.api.replicaFloor" -}}
{{- if .Values.autoscaling.enabled -}}
{{- .Values.autoscaling.minReplicas -}}
{{- else -}}
{{- include "url-shortener.api.replicaCount" . -}}
{{- end -}}
{{- end -}}

{{/*
PodDisruptionBudget minAvailable for the API.

An explicit value always wins. When unset it is derived as one below the
replica floor, which is the invariant the budget actually encodes: permit
exactly one voluntary eviction at a time and never fewer than one survivor.

Derived rather than fixed because the floor differs per environment
(infrastructure/environments/staging sets minReplicas: 2, production sets 3)
and a hardcoded default of 2 is simultaneously correct for production and a
permanent drain deadlock for staging.
*/}}
{{- define "url-shortener.api.pdbMinAvailable" -}}
{{- if .Values.podDisruptionBudget.minAvailable -}}
{{- .Values.podDisruptionBudget.minAvailable -}}
{{- else -}}
{{- max 1 (sub (int (include "url-shortener.api.replicaFloor" .)) 1) -}}
{{- end -}}
{{- end -}}

{{- define "url-shortener.serviceAccountName" -}}
{{- if .Values.serviceAccount.create -}}
{{- default (include "url-shortener.fullname" .) .Values.serviceAccount.name -}}
{{- else -}}
{{- default "default" .Values.serviceAccount.name -}}
{{- end -}}
{{- end -}}

{{/*
Image reference.

Digest wins over tag when both are set. A tag can be repointed at different
bytes after it has been scanned and approved; a digest cannot, which is the
only way "the thing we tested" and "the thing running" are provably identical.
*/}}
{{- define "url-shortener.image" -}}
{{- $tag := default .Chart.AppVersion .Values.image.tag -}}
{{- if .Values.image.digest -}}
{{- printf "%s@%s" .Values.image.repository .Values.image.digest -}}
{{- else -}}
{{- printf "%s:%s" .Values.image.repository $tag -}}
{{- end -}}
{{- end -}}

{{/*
Name of the Secret the pods read. Both modes converge on one name so the
Deployment's envFrom does not have to branch — and so switching modes does not
force a spec change that triggers an unrelated rollout.
*/}}
{{- define "url-shortener.secretName" -}}
{{- if eq .Values.secrets.mode "external" -}}
{{- default (printf "%s-secrets" (include "url-shortener.fullname" .)) .Values.secrets.existingSecret -}}
{{- else -}}
{{- printf "%s-secrets" (include "url-shortener.fullname" .) -}}
{{- end -}}
{{- end -}}

{{- define "url-shortener.configMapName" -}}
{{- printf "%s-config" (include "url-shortener.fullname" .) -}}
{{- end -}}

{{/*
Checksum of the rendered ConfigMap, stamped onto pod templates.

Without it, `helm upgrade` with only a config change updates the ConfigMap and
changes nothing else — envFrom is read once at process start, so the running
pods keep the old configuration indefinitely and the release looks applied when
it is not.

Deliberately NOT extended to the Secret: in `external` mode the Secret is
written by the External Secrets Operator outside Helm's view, so its checksum is
unavailable at render time. Secret rotation restarts pods via the pipeline.
*/}}
{{- define "url-shortener.configChecksum" -}}
{{- include (print $.Template.BasePath "/configmap.yaml") . | sha256sum -}}
{{- end -}}

{{/*
Container env shared by every workload. POD_NAME and friends are surfaced so a
log line or a metric can be traced to a specific replica after the pod is gone.
*/}}
{{- define "url-shortener.podEnv" -}}
- name: POD_NAME
  valueFrom:
    fieldRef:
      fieldPath: metadata.name
- name: POD_NAMESPACE
  valueFrom:
    fieldRef:
      fieldPath: metadata.namespace
- name: NODE_NAME
  valueFrom:
    fieldRef:
      fieldPath: spec.nodeName
{{- end -}}

{{- define "url-shortener.envFrom" -}}
- configMapRef:
    name: {{ include "url-shortener.configMapName" . }}
- secretRef:
    name: {{ include "url-shortener.secretName" . }}
{{- end -}}

{{/*
Migration command. Compiled JS, not `npm run migrate` — the npm script uses
tsx, which is a devDependency and absent from the production image.
*/}}
{{- define "url-shortener.migrateCommand" -}}
["node", "dist/infrastructure/db/migrate.js", "up"]
{{- end -}}
